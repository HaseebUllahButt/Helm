import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

test('remote leads stay visible, refresh, and keep their own helpers below them', async () => {
  const bundle = await build({ stdin: { contents: `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {Subagents} from './apps/web/src/session/Subagents';
    import {TeamSummary} from './apps/web/src/session/TeamSummary';
    const root = createRoot(document.getElementById('root'));
    const listeners = new Set();
    const lead = (id,status,working=0) => ({id,title:id,engine:'codex',profileId:'same-account',status:'idle',
      team:{working,blocked:0,failed:0},delegation:{parentId:'parent',parentMachine:'local',status,task:'',depth:1}});
    let rows = [lead('finished','done'),lead('waiting','done',1),lead('working','working')];
    let awayOnline = true;
    const nested = {id:'nested',title:'Nested helper',engine:'pi',status:'working',delegation:{parentId:'waiting',status:'working',depth:2}};
    let parent = {id:'parent',engine:'codex',status:'working',remoteHelpers:rows.map(s=>({id:s.id,machine:'away',status:s.delegation.status})).concat([{id:'removed',machine:'away',title:'Removed helper',status:'working'},{id:'offline',machine:'offline',title:'Offline helper',status:'working'}])};
    const client = {subscribe:id=>(window.subscribed??=[]).push(id),on:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},
      rpc:async(machine,method)=>{
        if(machine==='offline' || machine==='away' && !awayOnline) throw new Error('offline');
        if(method==='session.list') return {sessions:machine==='away'?[...rows,nested]:[]};
        if(method==='agent.list') return {agents:[]};
        return {};
      }};
    const team = [{ session: { ...lead('offline', 'working'), offline: true }, depth: 0 }];
    const render=()=>root.render(<><TeamSummary team={team} onManage={()=>{}} onStop={()=>{}} />
      <Subagents client={client} env={{id:'local',name:'Here',online:true}} parent={parent} onClose={()=>{}} /></>);
    window.finish=()=>{rows=rows.map(s=>s.id==='working'?lead(s.id,'done'):s); listeners.forEach(fn=>fn('away','session.update',{session:rows[2]}));};
    window.addLead=()=>{rows.push(lead('new-lead','working'));parent={...parent,remoteHelpers:rows.map(s=>({id:s.id,machine:'away',status:s.delegation.status}))};render();};
    window.disconnectLead=async()=>{
      awayOnline=false;
      listeners.forEach(fn=>fn('away','presence',{online:false}));
      listeners.forEach(fn=>fn('away','session.exit',{}));
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    };
    render();
  `, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, format: 'iife', jsx: 'automatic' });
  const browser = await chromium.launch({ headless: true, ...(process.env.HELM_TEST_CHROMIUM ? {executablePath:process.env.HELM_TEST_CHROMIUM} : {}) });
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    await page.getByRole('button', {name:'Waiting for its helpers, details', exact:true}).waitFor();
    await page.getByRole('button',{name:'Stopped, details',exact:true}).waitFor();
    assert.equal(await page.getByText('another machine is offline',{exact:true}).count(), 1);
    const summary = page.locator('.team-summary');
    await summary.locator('summary').getByText('1 offline', { exact: true }).waitFor();
    await summary.locator('summary').click();
    await summary.getByText('Last seen: Working', { exact: true }).waitFor();
    await page.locator('.group-offline').getByRole('button', { name: 'Last seen: Working, details' }).waitFor();
    assert.ok((await page.evaluate(()=>window.subscribed)).includes('away'));
    const waiting = page.locator('li').filter({has:page.getByRole('button',{name:'Waiting for its helpers, details',exact:true})}).first();
    assert.equal(await waiting.locator('summary').count(), 0, 'no separate helper header');
    await waiting.getByRole('button').filter({hasText:'1 helper'}).click();
    await page.getByText('Nested helper',{exact:true}).waitFor({state:'visible'});
    await page.evaluate(()=>window.finish());
    await page.waitForFunction(()=>document.querySelectorAll('[aria-label="Done, details"]').length===2);
    await page.evaluate(()=>window.addLead());
    await page.getByText('new-lead',{exact:true}).waitFor();
    await page.evaluate(()=>window.disconnectLead());
    const savedLead = page.locator('li').filter({ has: page.getByText('waiting', { exact: true }) }).first();
    assert.equal(await savedLead.getByText('Nested helper', { exact: true }).isVisible(), true);
    assert.equal(await savedLead.locator('li').filter({ hasText: 'Nested helper' })
      .getByRole('button', { name: 'Last seen: Working, details' }).count(), 1);
  } finally { await browser.close(); }
});

test('chat shows reconnect beside an approval and stops counting helpers on an offline machine', async t => {
  const bundle = await build({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { DrivenSession } from './apps/web/src/session/DrivenSession';
    const env = { id:'local', name:'Here', online:true, info:{} };
    const chat = { id:'parent', title:'Parent chat', cwd:'/project', engine:'codex', profileId:'work', status:'idle', driver:true,
      team:{working:1,blocked:0,failed:0}, remoteHelpers:[{id:'away-child',machine:'away',status:'done',team:{working:1,blocked:0,failed:0}}] };
    const recovery = {kind:'error',message:'Helm did not reconnect to the agent: timed out',at:421};
    const request = {requestId:'approval',kind:'command',title:'echo test',options:[{id:'allow',role:'allow',label:'Allow'}],defaultTo:'allow',seq:1};
    window.calls = [];
    const child = {id:'away-child',title:'Finished helper',engine:'codex',status:'idle',delegation:{parentId:'parent',parentMachine:'local',status:'done'},team:{working:1,blocked:0,failed:0}};
    const client = {pendingActions:()=>[],resumeActions:async()=>[],on:()=>()=>{},subscribe:()=>{},rpc:async (envId,method,params)=>{
      window.calls.push({method,params});
      if (method==='session.events') return {session:chat,events:[],pending:params.id==='approval-chat'?[request]:[],last:0};
      if (method==='session.list') return {sessions:envId==='away'?[child]:[]};
      if (method==='session.watch') return {last:0};
      if (method==='model.list') return {models:[],modes:[]};
      if (method==='agent.list') return {agents:[]};
      if (method==='session.commands') return {commands:[]};
      return {};
    }};
    const root = createRoot(document.getElementById('root'));
    window.draw = (online, ask) => root.render(<DrivenSession client={client} env={env} machines={[env,{id:'away',name:'Away',online}]}
      key={ask?'approval-chat':'parent'} session={ask?{...chat,id:'approval-chat',status:'blocked',recovery}:chat}
      onBack={()=>{}} onClosed={()=>{}} onArchived={()=>{}} onSession={()=>{}} />);
    window.draw(true, false);
  `, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, format: 'iife', jsx: 'automatic' });
  const browser = await chromium.launch({ headless: true, ...(process.env.HELM_TEST_CHROMIUM ? { executablePath: process.env.HELM_TEST_CHROMIUM } : {}) });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('http://helm-helper-test/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div class="session" id="root"></div>' }));
  await page.goto('http://helm-helper-test/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const working = page.locator('[aria-label="Helpers are still working"]');
  await working.waitFor({ state: 'attached' });
  await page.evaluate(() => window.draw(false, false));
  await working.waitFor({ state: 'detached' });
  await page.evaluate(() => window.draw(false, true));
  await page.locator('.ask-box').getByText('echo test', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Check connection' }).click();
  const call = await page.evaluate(() => window.calls.find(row => row.method === 'session.recover'));
  assert.deepEqual(call.params, { id: 'approval-chat', recoveryAt: 421, reconnect: true });
});
