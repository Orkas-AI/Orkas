import { expect, test } from './fixtures/orkas';
import { makeNamespacedDirectXlsx } from '../fixtures/make-minimal-office';

test('scrolled grid excludes sticky header overlays from drawable content', async ({ modelOrkas: app }, info) => {
  test.setTimeout(90_000);
  const main=app.page!;await main.evaluate(()=>(window as any).setLang('en'));
  const cid=(await app.invoke<any>('conversations.create',{title:'Scrolled cell selection'})).conversation.conversation_id;
  const bytes=makeNamespacedDirectXlsx({rows:Array.from({length:60},(_,i)=>['R'+String(i+1).padStart(2,'0')])});
  const u=await app.invoke<any>('conversations.attachments.upload',{cid,name:'scroll-grid.xlsx',data:bytes.toString('base64')});
  const file=(await app.invoke<any>('attachments.absPath',{cid,name:u.info.name})).path;
  const preview=await app.openPreview(()=>main.evaluate(async a=>{await (window as any).openChatFileViewer(a.file,'scroll-grid.xlsx',{cid:a.cid});},{file,cid}));
  const frame=preview.locator('iframe[name="orkas-region-preview"]');
  await expect(frame).toBeVisible({timeout:30_000});
  await preview.locator('.region-question-open').click();
  await expect(preview.locator('.region-inline-overlay')).toBeVisible();
  const grid=preview.frameLocator('iframe[name="orkas-region-preview"]').locator('.sheet-content.active .table-wrapper');
  await expect(grid).toBeVisible();
  const b=(await grid.boundingBox())!;
  await preview.mouse.move(b.x+60,b.y+180);await preview.mouse.wheel(0,360);
  await expect.poll(()=>grid.evaluate(el=>el.scrollTop)).toBeGreaterThan(100);
  const header=await preview.frameLocator('iframe[name="orkas-region-preview"]').locator('.sheet-content.active .col-header').first().boundingBox();
  expect(header).not.toBeNull();
  const geo=await preview.evaluate(async()=> (await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry);
  expect(geo.clip.y).toBeGreaterThanOrEqual(header!.y+header!.height-.5);
  // Select the actual populated cell, not the generic middle-of-viewport
  // rectangle (which is blank space beside this one-column workbook).
  const cell=(await preview.frameLocator('iframe[name="orkas-region-preview"]').getByText('R24',{exact:true}).boundingBox())!;
  expect(cell.y).toBeGreaterThan(header!.y+header!.height);
  await preview.mouse.move(cell.x+cell.width+3,cell.y+cell.height+3);
  await preview.mouse.down();
  await preview.mouse.move(cell.x-3,cell.y-3,{steps:5});
  await preview.mouse.up();
  await expect(preview.locator('.region-inline-form')).toBeVisible();
  const form=preview.locator('.region-inline-form');await form.locator('textarea').fill('Only these scrolled rows');
  const add=form.getByRole('button',{name:'Add to batch',exact:true});await expect(add).toBeEnabled({timeout:30_000});
  await preview.screenshot({path:info.outputPath('scrolled-grid.png')});
  await add.click();await expect(form).toBeHidden({timeout:30_000});
  // Capture hides chrome before the durable draft transition finishes.
  await expect.poll(async()=>preview.evaluate(async a=>(await (window as any).orkas.invoke('regionQuestions.call',{action:'open',cid:a.cid,path:a.file})).draft.items.length,{cid,file})).toBe(1);
  const opened=await preview.evaluate(async a=>(window as any).orkas.invoke('regionQuestions.call',{action:'open',cid:a.cid,path:a.file}),{cid,file});
  expect(opened.draft.items).toHaveLength(1);
  expect(opened.draft.items[0].evidence.text).toContain('R24');
  expect(opened.draft.items[0].evidence.text).not.toContain('R01');
  expect(app.modelRequests).toHaveLength(0);
});
