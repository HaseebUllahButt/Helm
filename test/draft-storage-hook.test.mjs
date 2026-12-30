import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';

const bundle=await build({stdin:{contents:"export { useDraftImages, holdsDraftImages } from './apps/web/src/session/useDraftImages'; export { useDraftStorage } from './apps/web/src/useDraftStorage'; export { settleDraftImages } from './apps/web/src/session/useDraftImages';",resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'cjs',external:['react']});
function fixture(readDenied=false, browser={}) {
  const saved=new Map([['helm-draft:pc:chat','older words']]), hooks=[], listeners=new Map();
  let cursor=0, denyRead=readDenied, denyWrite=false, denyClear=false;
  const react={
    useState(v){const i=cursor++; if(!(i in hooks))hooks[i]=typeof v==='function'?v():v;return [hooks[i],n=>{hooks[i]=typeof n==='function'?n(hooks[i]):n;}];},
    useMemo(fn){const i=cursor++; return hooks[i] ??= fn();},
    useRef(v){const i=cursor++; return hooks[i] ??= {current:v};},
    useCallback(fn){cursor++;return fn;},
    useEffect(fn){const i=cursor++;if(!(i in hooks)){hooks[i]=fn();}},
  };
  const localStorage={getItem:k=>{if(denyRead)throw Error();return saved.get(k)??null;},setItem:(k,v)=>{if(denyWrite)throw Error();saved.set(k,v);},removeItem:k=>{if(denyClear)throw Error();saved.delete(k);}};
  const window={addEventListener:(k,v)=>listeners.set(k,v),removeEventListener:k=>listeners.delete(k),dispatchEvent:e=>listeners.get(e.type)?.(e)};
  const timers=[]; const module={exports:{}};
  vm.runInNewContext(bundle.outputFiles[0].text,{module,exports:module.exports,require:()=>react,localStorage,window,setTimeout:fn=>timers.push(fn),clearTimeout(){},...browser,CustomEvent:class{constructor(type,opts){this.type=type;this.detail=opts.detail;}}});
  return {
    images(){cursor=0; return module.exports.useDraftImages('pc','chat');}, settle:()=>module.exports.settleDraftImages(),
    /** Run the retries that wait. */
    retry(){for (const fn of timers.splice(0)) fn();},
    leave(){for (const hook of hooks) if (typeof hook==='function') hook();},
    holdsImages:()=>module.exports.holdsDraftImages('pc','chat'),
    render(){cursor=0;return module.exports.useDraftStorage('pc','chat');},remount(){hooks.length=0;listeners.clear();},saved,setRead:v=>{denyRead=v;},setWrite:v=>{denyWrite=v;},setClear:v=>{denyClear=v;}};
}

test('a failed read does not overwrite unseen words, and the new words stay in the page',()=>{
  const f=fixture(true); const draft=f.render(); assert.equal(draft.initial,'');
  f.setRead(false); draft.save('new words');
  assert.equal(f.saved.get('helm-draft:pc:chat'),'older words');
  assert.equal(f.render().unsaved,true);
  f.remount(); assert.equal(f.render().initial,'new words');
});

test('words that the browser refused are saved by a later try',()=>{
  const f=fixture(); const draft=f.render();
  f.setWrite(true); assert.equal(draft.save('new words'),false);
  f.retry(); assert.equal(draft.isSaved(),false);
  f.setWrite(false); f.retry();
  assert.equal(f.saved.get('helm-draft:pc:chat'),'new words'); assert.equal(draft.isSaved(),true);
  f.setClear(true); draft.save(''); f.remount(); assert.equal(f.render().initial,'','cleared words do not come back');
  f.setClear(false); f.retry(); assert.equal(f.saved.has('helm-draft:pc:chat'),false);
});

test('an unsaved draft is still there after leaving and returning',()=>{
  const f=fixture(); const draft=f.render();
  f.setWrite(true); draft.save('unfinished words');
  f.remount(); const returned=f.render();
  assert.equal(returned.initial,'unfinished words');
  assert.equal(returned.isSaved(),false);
  assert.equal(f.saved.get('helm-draft:pc:chat'),'older words');
});

// Run the browser's timeout and retry callbacks without sleeping.
function slowStorage(failedOpens=Infinity) {
  const later=[];
  const files=[{name:'notes.pdf', mime:'application/pdf', data:'YWJj'}];
  const db={transaction(){
    const tx={objectStore:()=>({
      get:()=>({result:files}),
      put:value=>{ files.splice(0,files.length,...value); return {}; }, delete:()=>{ files.length=0; return {}; },
    })};
    queueMicrotask(()=>tx.oncomplete());
    return tx;
  }};
  const indexedDB={open(){
    const request={result:db};
    queueMicrotask(()=>failedOpens-- > 0 ? request.onerror() : request.onsuccess());
    return request;
  }};
  const f=fixture(false,{indexedDB,// The first tries follow at once. The later ones wait for f.retry().
    setTimeout:(fn,ms)=>ms===15_000?later.push(fn):setImmediate(fn),clearTimeout:clearImmediate});
  return {f,files,recover(){failedOpens=0; for (const fn of later.splice(0)) fn();}};
}

const picture={name:'new.png', mime:'image/png', data:'YWJj'};

test('a paste before storage opens keeps the saved file even when the chat closes',async()=>{
  const {f,files}=slowStorage(1);
  f.saved.set('helm-draft:pc:chat','[File: notes.pdf]');
  const draft=f.images();
  draft.setImages(current=>[...current,picture]);
  f.leave();
  await f.settle();
  assert.deepEqual(files.map(file=>file.name),['notes.pdf','new.png']);
});

test('a new picture shows and cannot replace files that the browser hides',async()=>{
  const {f,files,recover}=slowStorage();
  f.saved.set('helm-draft:pc:chat','[File: notes.pdf]');
  assert.equal(await f.holdsImages(),true);
  f.images().setImages(current=>[...current,picture]);
  await f.settle();
  const waiting=f.images();
  assert.deepEqual(waiting.images.map(file=>file.name),['new.png']);
  assert.equal(waiting.loading,false,'the owner can send'); assert.equal(waiting.unsaved,true); assert.equal(waiting.unread,true);
  assert.equal(files[0].name,'notes.pdf');
  recover(); await f.settle();
  assert.deepEqual(files.map(file=>file.name),['notes.pdf','new.png']);
  assert.equal(f.images().unsaved,false);
});

test('a sent file is not kept, and one from a full browser survives a visit to another chat',async()=>{
  const {f,files,recover}=slowStorage();
  files.length=0;
  f.images().setImages(current=>[...current,picture]);
  await f.settle();
  f.leave(); f.remount();
  const back=f.images();
  assert.deepEqual(back.images.map(file=>file.name),['new.png']);
  back.setImages(current=>current.filter(file=>file.name!=='new.png'));
  recover(); await f.settle();
  assert.equal(f.images().images.length,0); assert.equal(files.length,0);
});

test('notes on lines outlive a reload, also unfinished and refused ones, and go out whole',async()=>{
  const code=await build({stdin:{contents:"export * from './apps/web/src/session/diffNotes';",resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'cjs',external:['react']});
  const saved=new Map(), timers=[]; let full=false;
  const localStorage={getItem:k=>saved.get(k)??null,setItem:(k,v)=>{if(full)throw Error();saved.set(k,v);},removeItem:k=>saved.delete(k)};
  const page=()=>{const module={exports:{}};vm.runInNewContext(code.outputFiles[0].text,{module,exports:module.exports,require:()=>({createContext(){}}),localStorage,setTimeout:fn=>timers.push(fn),clearTimeout(){}});return module.exports;};
  const note={id:'a',root:'~/app',path:'src/x.ts',from:2,to:3,side:'new',code:'+one\n+```',text:'Rename this.'};
  let notes=page().noteStore('pc','chat');
  notes.put(note); notes.put({...note,id:'b',text:'Half a no',draft:true}); notes.put({...note,id:'c',text:'',draft:true});
  let app=page(); notes=app.noteStore('pc','chat');
  assert.deepEqual(notes.list().map(n=>n.id).join(),'a,b','an editor without words does not come back');
  assert.equal(app.noteStore('pc','other').list().length,0);
  full=true; notes.put({...note,id:'d',text:'Later'}); full=false; for(const fn of timers.splice(0))fn();
  app=page(); notes=app.noteStore('pc','chat');
  assert.equal(notes.list().length,3,'a note that the browser refused is saved by a later try');
  const sent=app.withNotes('Two things.',app.readyNotes(notes.list()));
  assert.ok(sent.startsWith('Two things.')&&sent.includes('src/x.ts, lines 2–3\n````diff\n+one\n+```\n````\nRename this.')&&sent.includes('Later'));
  assert.ok(!sent.includes('Half a no'),'an unfinished note stays');
});
