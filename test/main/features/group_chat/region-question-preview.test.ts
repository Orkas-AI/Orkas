import { expect, it, vi } from 'vitest';
const attachments=vi.hoisted(()=>({resolve:vi.fn()}));
vi.mock('../../../../src/main/features/chat_attachments',()=>({resolveAttachmentAbsPath:attachments.resolve}));
import { previewFormat, previewCaptureRect, readPreviewGeometry } from '../../../../src/main/features/group_chat/region-question-preview';

it('covers every existing non-media preview family, without claiming opaque or legacy Word files', () => {
  for (const suffix of ['md','markdown','txt','py','json','csv','tsv','html','htm','png','svg','gif','avif','xls','xlsx','xlsm'])
    expect(previewFormat('sample.' + suffix)).toBe(true);
  for (const suffix of ['mp4','mp3','doc','ppt','exe','zip','pdf','docx','pptx']) expect(previewFormat('sample.' + suffix)).toBe(false);
});

it('captures only inward-rounded visible selected pixels, never hidden document or viewer chrome', () => {
  const page = { x: -200, y: -500, width: 3000, height: 10000 };
  const clip = { x: 10, y: 40, width: 700, height: 500 };
  expect(previewCaptureRect(page, clip, { x: .1, y: .06, width: .1, height: .01 })).toEqual({ x: 100, y: 100, width: 300, height: 100 });
  expect(() => previewCaptureRect(page, clip, { x: 0, y: 0, width: .2, height: .1 })).toThrow();
  expect(() => previewCaptureRect(page, clip, { x: .1, y: .06, width: NaN, height: .01 })).toThrow();
  expect(() => previewCaptureRect(page, clip, { x: .1, y: .06, width: .00001, height: .00001 })).toThrow();
});

it('keeps the production preview suffix inventory covered and keeps audio/video outside region scope', () => {
  const {readFileSync}=require('node:fs');
  const {_kindOf}=require('../../../../src/renderer/modules/chat-file-viewer.js');
  const source=readFileSync('src/renderer/modules/chat-file-viewer.js','utf8');
  const suffixes=new Set<string>(Array.from(source.matchAll(/'([.][a-z0-9]+)'/g),(m:any)=>m[1]));
  const canonical=new Set(['pdf','docx','docm','pptx','pptm']);
  let supported=0;
  for(const suffix of suffixes){
    const kind=_kindOf('source'+suffix);
    if(['audio','video','unsupported'].includes(kind)){expect(previewFormat('source'+suffix)).toBe(false);continue;}
    supported++;
    expect(previewFormat('source'+suffix)||canonical.has(suffix.slice(1)),suffix).toBe(true);
  }
  expect(supported).toBeGreaterThan(50);
});

it('clamps hostile HTML geometry to the independently measured iframe and never extracts page-script-supplied text', async () => {
  const {vi}=await import('vitest');
  const sharp=(await import('sharp')).default;
  const {readPreviewGeometry,previewLayoutHash,capturePreviewRegion}=await import('../../../../src/main/features/group_chat/region-question-preview');
  const {resolve}=await import('node:path');
  const {chatMediaLocalUrl}=await import('../../../../src/main/util/chat-media-url');
  const file=resolve('source.html');
  const identity={path:file,frame:true,frameUrl:chatMediaLocalUrl(file),viewport:{width:1000,height:800},toolbarHeight:40,offset:{x:100,y:80,width:300,height:200},frameClip:{x:100,y:80,width:300,height:200}};
  const geometry={format:'preview',rotation:0,pageCount:1,clip:{x:-1000,y:-1000,width:10000,height:10000},viewport:{width:300,height:200},pages:[{page:1,x:-1180,y:-1200,width:10240,height:10240}],layout:{width:10240,height:10240,spans:[{text:'OUTSIDE_CANARY',x:.126,y:.126,width:.005,height:.005}]}};
  const png=await sharp({create:{width:160,height:80,channels:4,background:'#ddeeff'}}).png().toBuffer();
  const frame={name:'orkas-region-preview',url:identity.frameUrl,executeJavaScript:vi.fn(async()=>structuredClone(geometry))};
  const sender={executeJavaScript:vi.fn(async script=>script.includes('_viewerCurrentPath')?identity:undefined),mainFrame:{frames:[frame]},capturePage:vi.fn(async()=>({resize:()=>({toPNG:()=>png})})),isDestroyed:()=>false,getZoomFactor:()=>1} as any;
  const checked=await readPreviewGeometry(sender,1,false,true);
  expect(checked.clip).toEqual({x:100,y:80,width:300,height:200});
  const crop=await capturePreviewRegion(sender,1,{x:.125,y:.125,width:.015625,height:.0078125},previewLayoutHash(checked));
  expect(sender.capturePage).toHaveBeenCalledWith({x:200,y:160,width:160,height:80});
  expect(crop.text).toBe('');
  expect(crop.png).toEqual(png);
  // The saved viewport is the page's own area, not the toolbar row above it.
  expect(crop.viewport).toEqual({width:1000,height:760,zoom:1});
});

it('preserves a hidden worksheet when the native preview has a fractional width', async () => {
  const frameUrl = 'blob:file:///owned-workbook';
  const host = { x: 0, y: 40, width: 400.5, height: 500 };
  const inactive = { page: 1, x: -1_000_000, y: -1_000_000, width: 1, height: 1 };
  const active = { page: 2, x: 0, y: 0, width: 400, height: 500 };
  const identity = { path: 'source.xlsx', frame: true, frameUrl, frameClip: host,
    offset: host, viewport: { width: 800, height: 600 } };
  const geometry = { format: 'preview', surface: 'sheet', rotation: 0, pageCount: 2,
    clip: { x: 0, y: 0, width: 400, height: 500 }, viewport: { width: 400, height: 500 },
    pages: [inactive, active] };
  const frame = { name: 'orkas-region-preview', url: frameUrl,
    executeJavaScript: async () => structuredClone(geometry) };
  const sender = {
    executeJavaScript: async () => identity,
    mainFrame: { frames: [frame] },
  } as unknown as Parameters<typeof readPreviewGeometry>[0];

  const checked = await readPreviewGeometry(sender, 2, true);
  expect(checked.pages).toEqual([inactive, { page: 2, ...host }]);
  expect(checked.clip).toEqual(host);
  expect(() => previewCaptureRect(checked.pages[0], checked.clip, { x: 0, y: 0, width: 1, height: 1 })).toThrow();
});

it('keeps timed-out native operations admitted until settlement instead of queuing more work', async () => {
  const {vi}=await import('vitest');
  const {readPreviewGeometry}=await import('../../../../src/main/features/group_chat/region-question-preview');
  vi.useFakeTimers();
  const releases:Array<(value:unknown)=>void>=[];
  try{
    const geometry={format:'preview',rotation:0,pageCount:1,clip:{x:0,y:0,width:200,height:200},pages:[{page:1,x:0,y:0,width:200,height:200}]};
    const run=vi.fn(()=>new Promise(resolve=>releases.push(resolve)));
    const sender={executeJavaScript:async()=>({path:'source.md',viewport:{width:400,height:400}}),mainFrame:{frames:[],executeJavaScript:run}} as any;
    const first=readPreviewGeometry(sender).catch(e=>e.code),second=readPreviewGeometry(sender).catch(e=>e.code);
    for(let i=0;i<12;i++)await Promise.resolve();
    await expect(readPreviewGeometry(sender)).rejects.toMatchObject({code:'renderer_busy'});
    await vi.advanceTimersByTimeAsync(3000);
    expect(await first).toBe('renderer_busy');expect(await second).toBe('renderer_busy');
    await expect(readPreviewGeometry(sender)).rejects.toMatchObject({code:'renderer_busy'});
    expect(run).toHaveBeenCalledTimes(2);
    releases.forEach(resolve=>resolve(geometry));await Promise.resolve();await Promise.resolve();
    run.mockImplementation(()=>Promise.resolve(geometry));
    await expect(readPreviewGeometry(sender)).resolves.toMatchObject(geometry);
  }finally{vi.useRealTimers();}
});

it('does not detach or steal an already active inspector for a scriptless legacy preview', async () => {
  const {vi}=await import('vitest');const {readPreviewGeometry}=await import('../../../../src/main/features/group_chat/region-question-preview');
  const attach=vi.fn(),detach=vi.fn(),run=vi.fn();
  const sender={executeJavaScript:async()=>({path:'source.xls',frame:true,frameUrl:'blob:file:///owned',viewport:{width:800,height:600},offset:{x:0,y:0,width:800,height:500}}),mainFrame:{frames:[{name:'orkas-region-preview',url:'blob:file:///owned',executeJavaScript:run}]},debugger:{isAttached:()=>true,attach,detach}} as any;
  await expect(readPreviewGeometry(sender)).rejects.toMatchObject({code:'renderer_busy'});
  expect(attach).not.toHaveBeenCalled();expect(detach).not.toHaveBeenCalled();expect(run).not.toHaveBeenCalled();
});

it('resolves task image URLs in main and rejects substituted paths or a different source task',async()=>{
  const {previewIdentity,previewImageSourcePath}=await import('../../../../src/main/features/group_chat/region-question-preview');
  const identity={path:'C:\\source.png',cid:'original',image:true,src:'chat-media://cid/original/photo.png',viewport:{width:800,height:600}};
  const sender={executeJavaScript:async()=>identity} as any;
  attachments.resolve.mockReturnValue({ok:true,absPath:'C:\\source.png'});
  await expect(previewImageSourcePath('owner',sender,'original')).resolves.toBe('C:\\source.png');
  expect(attachments.resolve).toHaveBeenCalledWith('owner','original','photo.png');
  await expect(previewImageSourcePath('owner',sender,'other-task')).rejects.toMatchObject({code:'region_unlocatable'});
  identity.path='C:\\substituted.png';
  await expect(previewIdentity(sender,'owner')).rejects.toMatchObject({code:'region_unlocatable'});
});
