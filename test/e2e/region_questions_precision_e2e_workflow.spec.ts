import { expect, test } from './fixtures/orkas';
import { expectSelectedText } from './fixtures/region-text';

test('Markdown partial text, screenshot evidence and explicit close discard',async({modelOrkas:app},info)=>{
  test.setTimeout(150_000);
  const main=app.page!;
  const cid=(await app.invoke<any>('conversations.create',{title:'Preview precision'})).conversation.conversation_id;
  const name = 'selection-patterns.md';
  const text = [
    '# Selection patterns',
    '',
    'This renderer is vanilla HTML and supports exact text selection.',
    '',
    'The preview also supports screenshot evidence from an empty margin.',
    '',
    'Reopening the file preserves the saved batch.',
  ].join('\n');
  const up=await app.invoke<any>('conversations.attachments.upload',{cid,name,data:Buffer.from(text).toString('base64')});
  const abs=await app.invoke<any>('attachments.absPath',{cid,name:up.info.name});
  const page=await app.openPreview(()=>main.evaluate(async a=>(window as any).openChatFileViewer(a.path,a.name,{cid:a.cid}),{path:abs.path,name,cid}));
  await page.evaluate(()=>(window as any).setLang('zh'));
  await page.locator('.region-question-open').click();
  const form=page.locator('.region-inline-form');
  const points=await page.locator('.ctx-viewer-md,.chat-file-viewer-md').first().evaluate(el=>{
    const w=document.createTreeWalker(el,NodeFilter.SHOW_TEXT);let n:Node|null;
    while(n=w.nextNode())if(n.textContent?.includes('renderer is vanilla')){
      const i=n.textContent.indexOf('vanilla')+1,r=document.createRange();
      r.setStart(n,i);r.setEnd(n,i+1);const a=r.getBoundingClientRect();
      r.setStart(n,i+2);r.setEnd(n,i+3);const b=r.getBoundingClientRect();
      return {a:{x:a.left+.1,y:a.top+a.height/2},b:{x:b.right-.1,y:b.top+b.height/2}};
    }
    throw new Error('Fixture text missing');
  });
  await page.mouse.move(points.a.x,points.a.y);await page.mouse.down({clickCount:3});
  await page.mouse.move(points.b.x,points.b.y,{steps:10});
  expect(await page.evaluate(()=>window.getSelection()?.toString())).toBe('ani');
  await page.mouse.up({clickCount:3});
  await page.screenshot({path:info.outputPath('selection.png')});
  await expect(form).toBeVisible();
  await expect(form.locator('.region-inline-quote')).toHaveCount(0);
  await expectSelectedText(page,'ani','ani','renderer is vanilla');
  await form.locator('textarea').fill('精确保留');
  await expectSelectedText(page,'ani','ani','renderer is vanilla');
  await form.getByRole('button',{name:'加入批次',exact:true}).click();
  await expect(page.locator('.region-inline-count-value')).toHaveText('1');
  const managed=await app.invoke<any>('regionQuestions.call',{action:'manage',cid});
  const source=managed.drafts[0].source;
  let draft=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(draft.items[0].evidence.text).toBe('ani');
  // A blank margin starts the unchanged screenshot path.
  const clip=await page.evaluate(async()=> (await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry.clip);
  await page.mouse.move(clip.x+2,points.a.y+30);await page.mouse.down();
  await page.mouse.move(points.b.x,points.a.y+60,{steps:10});await page.mouse.up();
  await expect(form).toBeVisible();
  await form.locator('textarea').fill('截图问题');
  await form.getByRole('button',{name:'加入批次',exact:true}).click();
  await expect(page.locator('.region-inline-count-value')).toHaveText('2');
  // Close cancellation keeps the unsaved edit and already saved batch intact.
  await page.mouse.move(clip.x+2,points.a.y+70);await page.mouse.down();
  await page.mouse.move(points.b.x,points.a.y+90,{steps:10});await page.mouse.up();
  await form.locator('textarea').fill('尚未保存');
  const win=await app.electronApp!.browserWindow(page);
  await win.evaluate(w=>w.close());
  await expect(page.getByRole('button',{name:'放弃并退出',exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('close-confirm.png')});
  await page.getByRole('button',{name:'继续编辑',exact:true}).click();
  await expect(form.locator('textarea')).toHaveValue('尚未保存');
  await page.keyboard.press('Escape');
  await expect(page.locator('.region-inline-root')).toBeHidden();
  await win.evaluate(w=>w.close());
  await expect(page.getByRole('button',{name:'放弃并退出',exact:true})).toBeVisible();
  await page.getByRole('button',{name:'放弃并退出',exact:true}).click();
  await expect.poll(()=>page.isClosed()).toBe(true);
  draft=(await app.invoke<any>('regionQuestions.call',{action:'draft',source})).draft;
  expect(draft.items).toHaveLength(2);
  expect(app.modelRequests).toHaveLength(0);
  const reopened=await app.openPreview(()=>main.evaluate(async a=>(window as any).openChatFileViewer(a.path,a.name,{cid:a.cid}),{path:abs.path,name,cid}));
  await reopened.evaluate(()=>(window as any).setLang('zh'));
  await reopened.locator('.region-question-open').click();
  await expect(reopened.locator('.region-inline-count-value')).toHaveText('2');
  app.setModelTextReplies(['Controlled text answer.','Controlled screenshot answer.']);
  await reopened.getByRole('button',{name:'提交全部',exact:true}).click();
  // One grouped user question plus two independently attributed answers.
  await expect(main.locator('.region-question-links')).toHaveCount(3,{timeout:90_000});
  expect(app.modelRequests).toHaveLength(2);
});
