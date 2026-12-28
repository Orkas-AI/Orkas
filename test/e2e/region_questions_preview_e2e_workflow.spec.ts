import { expect, test } from './fixtures/orkas';
import { readFileSync,writeFileSync,unlinkSync,existsSync } from 'node:fs';
import * as path from 'node:path';
import sharp from 'sharp';
import AdmZip from 'adm-zip';
import { createHash } from 'node:crypto';
import { makeMinimalXlsx } from '../fixtures/make-minimal-office';

async function floatingPictureWorkbook(){
  const zip=new AdmZip(makeMinimalXlsx({rows:Array.from({length:14},(_,i)=>['ROW '+i,'Picture source','C','D'])}));
  const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const put=(name:string,value:string)=>zip.addFile(name,Buffer.from(value));
  const sheet=zip.readAsText('xl/worksheets/sheet1.xml').replace('<worksheet ',`<worksheet xmlns:r="${rel}" `).replace('</worksheet>','<drawing r:id="rIdDrawing"/></worksheet>');
  zip.updateFile('xl/worksheets/sheet1.xml',Buffer.from(sheet));
  put('xl/worksheets/_rels/sheet1.xml.rels',`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdDrawing" Type="${rel}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`);
  put('xl/drawings/drawing1.xml',`<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${rel}"><xdr:twoCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:to><xdr:col>3</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>6</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to><xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Region Picture"/><xdr:cNvPicPr/></xdr:nvPicPr><xdr:blipFill><a:blip r:embed="rIdImage"/><a:stretch><a:fillRect/></a:stretch></xdr:blipFill><xdr:spPr><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr></xdr:pic><xdr:clientData/></xdr:twoCellAnchor></xdr:wsDr>`);
  put('xl/drawings/_rels/drawing1.xml.rels',`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImage" Type="${rel}/image" Target="../media/image1.png"/></Relationships>`);
  zip.addFile('xl/media/image1.png',await sharp({create:{width:180,height:100,channels:4,background:'#ffb84d'}}).png().toBuffer());
  const types=zip.readAsText('[Content_Types].xml').replace('</Types>','<Default Extension="png" ContentType="image/png"/><Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/></Types>');
  zip.updateFile('[Content_Types].xml',Buffer.from(types));return zip.toBuffer();
}

const samples = [
  {name:'source.md',bytes:()=>Buffer.from('# Native Markdown\n\nSELECTED_FACT\n\n**Keep original formatting.**\n\n'+'Other paragraph.\n\n'.repeat(40))},
  {name:'source.py',bytes:()=>Buffer.from('# Native source code\nSELECTED_FACT = 42\n\n'+'# preserve scrolling and literal code\n'.repeat(80))},
  {name:'source.csv',bytes:()=>Buffer.from('name,value\nSELECTED_FACT,42\nnext,53\n')},
  {name:'source.html',bytes:()=>Buffer.from('<!doctype html><html><body style="margin:24px;font:20px sans-serif"><h1>Native HTML</h1><p>SELECTED_FACT</p><div style="height:900px;background:#ddeeff">Original rendered page</div></body></html>')},
  // Its layout follows the window height, so a reference only resolves when the page gets its original area back.
  {name:'full-height.html',bytes:()=>Buffer.from('<!doctype html><html><body style="margin:0;font:20px sans-serif"><section style="height:100vh;background:#ddeeff">SELECTED_FACT</section><footer style="height:200px">Footer</footer></body></html>')},
  {name:'source-cid.png',bytes:()=>sharp({create:{width:600,height:400,channels:4,background:'#ddeeff'}}).png().toBuffer()},
  {name:'source.png',bytes:()=>sharp({create:{width:600,height:400,channels:4,background:'#ddeeff'}}).png().toBuffer()},
  {name:'source.tsv',bytes:()=>Buffer.from('name\tvalue\nSELECTED_FACT\t42\nnext\t53\n')},
  {name:'source.svg',bytes:()=>Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="400"><rect width="600" height="400" fill="#ddeeff"/><text x="40" y="100" font-size="30">SELECTED IMAGE</text></svg>')},
  {name:'source.xls',bytes:()=>readFileSync('test/fixtures/xls/inventory.xls')},
  {name:'picture.xlsx',bytes:floatingPictureWorkbook},
  {name:'large.xlsx',bytes:()=>makeMinimalXlsx({rows:Array.from({length:160},(_,i)=>['ROW '+i,'visible data '+i])})},
];
for(const sample of samples)test('native non-media selection '+sample.name,async({modelOrkas:app},info)=>{
  test.setTimeout(150_000);
  const main=app.page!;await main.evaluate(()=>(window as any).setLang('en'));
  const cid=(await app.invoke<any>('conversations.create',{title:'Native preview regions'})).conversation.conversation_id;
  const bytes=await sample.bytes();
  const generated=sample.name.endsWith('.svg');
  const upload=await app.invoke<any>('conversations.attachments.upload',{cid,name:generated?'svg-source.txt':sample.name,data:(generated?Buffer.from('SVG fixture location'):bytes).toString('base64')});
  expect(upload.ok).toBe(true);
  const resolved=await app.invoke<any>('attachments.absPath',{cid,name:upload.info.name});
  if(generated){resolved.path=path.join(path.dirname(resolved.path),sample.name);writeFileSync(resolved.path,bytes);}
  const beforePreview=app.rendererDiagnosticCheckpoint();
  const preview=await app.openPreview(()=>main.evaluate(async a=>{if(a.cidImage)await (window as any).openChatImageLightbox('chat-media://cid/'+a.cid+'/'+encodeURIComponent(a.attachmentName),a.name,{cid:a.cid});else await (window as any).openChatFileViewer(a.path,a.name,{cid:a.cid});},{path:resolved.path,name:sample.name,attachmentName:upload.info.name,cid,cidImage:sample.name==='source-cid.png'}));
  await expect(preview.locator('.region-question-open:visible')).toBeVisible({timeout:30_000});
  if(sample.name==='source.md'){const win=await app.electronApp!.browserWindow(preview);await win.evaluate(w=>w.setContentSize(700,600));}
  if(sample.name==='source.svg'){await preview.locator('.chat-lightbox-zoom-in').click();await preview.waitForTimeout(200);}
  await expect.poll(()=>preview.evaluate(async()=>!!(await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'})).geometry),{timeout:30_000}).toBe(true);
  if(['source.md','source.py','large.xlsx'].includes(sample.name)){
    const target=sample.name==='large.xlsx'?preview.frameLocator('iframe').locator('.table-wrapper'):preview.locator(sample.name==='source.md'?'.ctx-viewer-md':'.chat-file-viewer-text');
    const b=(await target.boundingBox())!;await preview.mouse.move(b.x+b.width*.5,b.y+b.height*.5);await preview.mouse.wheel(0,350);
    await expect.poll(()=>target.evaluate(e=>e.scrollTop)).toBeGreaterThan(0);
    const scroll=await target.evaluate(e=>({top:e.scrollTop,left:e.scrollLeft}));
    await preview.evaluate(v=>(window as any).__originalScroll=v,scroll);
  }

  await preview.evaluate(()=>{(window as any).__content=document.querySelector('.chat-lightbox-img,.chat-file-viewer-body > iframe,.ctx-viewer-md,.chat-file-viewer-text,.delimited-preview');});
  await preview.locator('.region-question-open:visible').click();
  await expect(preview.locator('.region-inline-overlay')).toBeVisible();
  await expect(preview.locator('.region-question-panel,.region-question-coordinates')).toHaveCount(0);
  expect(await preview.evaluate(()=>(window as any).__content===document.querySelector('.chat-lightbox-img,.chat-file-viewer-body > iframe,.ctx-viewer-md,.chat-file-viewer-text,.delimited-preview'))).toBe(true);
  if(['source.md','source.py','large.xlsx'].includes(sample.name)){
    const target=sample.name==='large.xlsx'?preview.frameLocator('iframe').locator('.table-wrapper'):preview.locator(sample.name==='source.md'?'.ctx-viewer-md':'.chat-file-viewer-text');
    expect(await target.evaluate(e=>({top:e.scrollTop,left:e.scrollLeft}))).toEqual(await preview.evaluate(()=>(window as any).__originalScroll));
  }

  let box=await preview.evaluate(async()=>{
    const {geometry:g}=await (window as any).orkas.invoke('regionQuestions.call',{action:'view_geometry'});
    const c=g.clip,p=g.pages.find((p:any)=>p.x+p.width>c.x&&p.y+p.height>c.y&&p.x<c.x+c.width&&p.y<c.y+c.height);
    const bar=document.querySelector('.region-inline-bar')!.getBoundingClientRect();
    const x=Math.max(p.x,c.x),y=Math.max(p.y,c.y),w=Math.min(p.x+p.width,c.x+c.width)-x,h=Math.min(p.y+p.height,c.y+c.height,bar.top-8)-y;
    return {x:x+w*.1,y:y+h*.1,width:w*.65,height:Math.min(h*.3,110)};
  });
  if(sample.name==='picture.xlsx'){
    const picture=preview.frameLocator('iframe[name="orkas-region-preview"]').locator('img[src^="data:image/png"],image').first();
    await expect(picture).toBeVisible();const p=(await picture.boundingBox())!;
    box={x:p.x+p.width*.1,y:p.y+p.height*.1,width:p.width*.6,height:p.height*.6};
  }
  expect(box.width).toBeGreaterThan(2);expect(box.height).toBeGreaterThan(2);
  await preview.mouse.move(box.x+box.width,box.y+box.height);await preview.mouse.down();await preview.mouse.move(box.x,box.y,{steps:5});await preview.mouse.up();
  const form=preview.locator('.region-inline-form');await expect(form).toBeVisible();
  await form.locator('textarea').fill('Explain this selected rendered content');
  await expect(form.getByRole('button',{name:'Submit',exact:true})).toBeEnabled({timeout:30_000});
  await preview.screenshot({path:info.outputPath(sample.name+'-inline.png')});
  const pageHeight=sample.name==='full-height.html'?(await preview.locator('iframe').boundingBox())!.height:0;
  const sourceFrame=sample.name==='source.xls'?await preview.locator('iframe').getAttribute('src'):null;
  if(sample.name==='source.xls'){
    // The saved crop and reopened reference must agree with a visible notice
    // overlapping the original selection.
    const notice = 'Temporary preview notice';
    await preview.evaluate(text => (window as any).uiToast(text, {variant:'warning', timeoutMs:10_000}), notice);
    const toast = preview.locator('.ui-toast', {hasText:notice});
    await expect(toast).toHaveCSS('opacity','1');
    const bounds = (await toast.boundingBox())!;
    expect(bounds.x).toBeLessThan(box.x+box.width);
    expect(bounds.x+bounds.width).toBeGreaterThan(box.x);
    expect(bounds.y).toBeLessThan(box.y+box.height);
    expect(bounds.y+bounds.height).toBeGreaterThan(box.y);
  }
  app.setModelTextReplies(['Controlled native preview answer.']);
  await form.getByRole('button',{name:'Submit',exact:true}).click();
  await expect(main.locator('.region-question-links')).toHaveCount(2,{timeout:90_000});
  expect(app.modelRequests).toHaveLength(1);
  const rows=readFileSync(app.workspaceRoot+'/account-e2e/cloud/chats/'+cid+'.jsonl','utf8').trim().split(/\r?\n/).map(s=>JSON.parse(s));
  expect(rows.filter(r=>r.from==='user')).toHaveLength(1);
  const batch=(await app.invoke<any>('regionQuestions.call',{action:'batch',cid,batchId:rows.find(r=>r.region_batch_id).id})).batch;
  expect(batch.items[0].status).toBe('completed');
  const sent:string[]=[];
  const scan=(v:any)=>{if(typeof v==='string'&&v.startsWith('data:image/png;base64,'))sent.push(createHash('sha256').update(Buffer.from(v.slice(v.indexOf(',')+1),'base64')).digest('hex'));else if(Array.isArray(v))v.forEach(scan);else if(v&&typeof v==='object')Object.values(v).forEach(scan);};
  app.modelRequests.forEach(scan);expect(sent.length).toBeGreaterThan(0);expect(sent.every(h=>h===batch.items[0].region.evidence.imageHash)).toBe(true);
  if(sample.name==='picture.xlsx'){const location=(await app.invoke<any>('regionQuestions.call',{action:'locate',cid,batchId:batch.id,regionId:batch.items[0].region.id})).location;const pixels=await sharp(Buffer.from(location.pngBase64,'base64')).removeAlpha().raw().toBuffer();let orange=0;for(let i=0;i<pixels.length;i+=3)if(pixels[i]>240&&pixels[i+1]>160&&pixels[i+1]<210&&pixels[i+2]<100)orange++;expect(orange).toBeGreaterThan(100);}
  const beforeReference=app.rendererDiagnosticCheckpoint();
  // History must reopen the immutable selected version, not the mutable source.
  if(sample.name==='source.png')unlinkSync(resolved.path);
  if(sample.name==='source.md')writeFileSync(resolved.path,'Replaced after submission');
  const reference=await app.openPreview(()=>main.locator('.region-question-links button').last().click());
  await expect(reference.locator('.region-question-highlight.is-target')).toBeVisible({timeout:30_000});
  await reference.screenshot({path:info.outputPath(sample.name+'-reference.png')});
  if(pageHeight){
    const {location}=await app.invoke<any>('regionQuestions.call',{action:'locate',cid,batchId:batch.id,regionId:batch.items[0].region.id});
    expect(location.previewViewport.height).toBe(pageHeight);
    expect((await reference.locator('iframe').boundingBox())!.height).toBe(pageHeight);
  }
  if(sample.name==='source.png')expect(existsSync(resolved.path)).toBe(false);
  else if(sample.name==='source.md')expect(readFileSync(resolved.path,'utf8')).toBe('Replaced after submission');
  else expect(readFileSync(resolved.path)).toEqual(bytes);
  if(sample.name==='source.xls'){
    const native=await app.invoke<any>('produced.officePreviewHtml',{cid,path:resolved.path});
    expect(native.allowScripts).not.toBe(true);expect(native.html).not.toMatch(/<script\b/i);
    expect(await reference.locator('iframe').getAttribute('sandbox')).toBe('');
    const referenceFrame=await reference.locator('iframe').getAttribute('src');
    // Chromium/Playwright init-script attempts are denied by the unchanged
    // scriptless iframe. Attribute only these exact frame/surface diagnostics,
    // after crop-only execution, reference recovery and no-script assertions.
    for(const [surface,url,after] of [[preview,sourceFrame,beforePreview],[reference,referenceFrame,beforeReference]] as const){
      await app.acknowledgeRendererFailure({surface,after,detail:"Blocked script execution in 'about:blank' because the document's frame is sandboxed and the 'allow-scripts' permission is not set.",count:1});
      await app.acknowledgeRendererFailure({surface,after,detail:`Blocked script execution in '${url}' because the document's frame is sandboxed and the 'allow-scripts' permission is not set.`,count:1});
    }
  }
});
