import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import vm from 'node:vm';

const bundle=await build({stdin:{contents:"export { useDraftImages, holdsDraftImages } from './apps/web/src/session/useDraftImages'; export { useDraftStorage } from './apps/web/src/useDraftStorage'; export { reportDraftFailure } from './apps/web/src/draftStore';",resolveDir:process.cwd(),loader:'ts'},bundle:true,write:false,format:'cjs',external:['react']});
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
  const module={exports:{}};
  vm.runInNewContext(bundle.outputFiles[0].text,{module,exports:module.exports,require:()=>react,localStorage,window,...browser,CustomEvent:class{constructor(type,opts){this.type=type;this.detail=opts.detail;}}});
  return {
    images(onError){cursor=0; return module.exports.useDraftImages('pc','chat',onError);},
    leave(){for (const hook of hooks) if (typeof hook==='function') hook();},
    holdsImages:()=>module.exports.holdsDraftImages('pc','chat'),
    render(){cursor=0;return module.exports.useDraftStorage('pc','chat');},remount(){hooks.length=0;listeners.clear();},saved,setRead:v=>{denyRead=v;},setWrite:v=>{denyWrite=v;},setClear:v=>{denyClear=v;},report:module.exports.reportDraftFailure};
}

test('a failed read stays visible and does not overwrite unseen words',()=>{
  const f=fixture(true); const draft=f.render(); assert.match(draft.error,/read.*draft/i);
  f.setRead(false); draft.save('new words');
  assert.equal(f.saved.get('helm-draft:pc:chat'),'older words');
  assert.match(f.render().error,/read.*draft/i);
});

test('save and clear failures stay visible until a save succeeds',()=>{
  const f=fixture(); let draft=f.render();
  f.setWrite(true); draft.save('new words'); assert.match(f.render().error,/save.*draft/i);
  f.setWrite(false); draft.save('new words'); assert.equal(f.render().error,'');
  f.setClear(true); draft.save(''); assert.match(f.render().error,/clear.*draft/i);
  f.setClear(false); draft.save(''); assert.equal(f.render().error,'');
});

test('an unsaved draft stays visible after leaving and returning',()=>{
  const f=fixture(); const draft=f.render();
  f.setWrite(true); draft.save('unfinished words');
  f.remount(); const returned=f.render();
  assert.equal(returned.initial,'unfinished words');
  assert.match(returned.error,/save.*draft/i);
  assert.equal(f.saved.get('helm-draft:pc:chat'),'older words');
});

test('words that could not move from a starting chat appear on entry',()=>{
  const f=fixture(); f.report('pc','chat','Cannot save this draft.','unfinished words');
  const draft=f.render();
  assert.equal(draft.initial,'unfinished words');
  assert.equal(draft.isSaved(),false);
  draft.save('edited words');
  assert.equal(draft.isSaved(),true);
  assert.equal(f.saved.get('helm-draft:pc:chat'),'edited words');
});

// Run the browser's timeout and retry callbacks without sleeping.
function slowStorage(failedOpens=Infinity) {
  const files=[{name:'notes.pdf', mime:'application/pdf', data:'YWJj'}];
  const db={transaction(){
    const tx={objectStore:()=>({
      get:()=>({result:files}),
      put:value=>{ files.splice(0,files.length,...value); return {}; },
    })};
    queueMicrotask(()=>tx.oncomplete());
    return tx;
  }};
  const indexedDB={open(){
    const request={result:db};
    queueMicrotask(()=>failedOpens-- > 0 ? request.onerror() : request.onsuccess());
    return request;
  }};
  const f=fixture(false,{indexedDB,setTimeout:setImmediate,clearTimeout:clearImmediate});
  return {f,files,recover(){failedOpens=0;}};
}

const picture={name:'new.png', mime:'image/png', data:'YWJj'};

test('a paste before storage opens keeps the saved file even when the chat closes',async()=>{
  const {f,files}=slowStorage(1);
  f.saved.set('helm-draft:pc:chat','[File: notes.pdf]');
  const draft=f.images(assert.fail);
  const save=draft.setImages(current=>[...current,picture]);
  f.leave();
  await save;
  assert.deepEqual(files.map(file=>file.name),['notes.pdf','new.png']);
});

test('unread files protect the chat and a new picture cannot replace them',async()=>{
  const {f,files,recover}=slowStorage();
  const errors=[];
  f.saved.set('helm-draft:pc:chat','[File: notes.pdf]');
  assert.equal(await f.holdsImages(),true);
  const draft=f.images(message=>errors.push(message));
  await draft.setImages(current=>[...current,picture]);
  recover();
  await draft.setImages(current=>current);
  assert.equal(files[0].name,'notes.pdf');
  assert.ok(errors.length);
});
