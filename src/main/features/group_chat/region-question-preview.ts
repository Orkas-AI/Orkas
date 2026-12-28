/** Native visible-preview evidence. No caller pixels, HTML, text or file grants. */
import type { WebContents, WebFrameMain } from 'electron';
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { chatMediaLocalPathFromUrl } from '../../util/chat-media-url';
import { imageMetadata } from '../../util/sharp-runtime';
import { RegionStateError } from './region-question-state';
import type { RegionRect } from './region-question-document';
import type { ViewerGeometry } from './region-question-viewer';

const extensions = new Set('md markdown txt log csv tsv jsonl ndjson rst tex srt vtt json yaml yml xml ini toml conf py pyi ts tsx js jsx mjs cjs sh bash zsh ps1 cmd bat rb go rs java kt c cpp cc h hpp css scss less sql graphql gql html htm png apng jpg jpeg jpe jfif webp gif avif bmp ico svg xls xlsx xlsm'.split(' '));
export function previewFormat(file: string): boolean { return extensions.has(path.extname(file).slice(1).toLowerCase()); }
function fail(): never { throw new RegionStateError('region_unlocatable'); }
const INACTIVE_SHEET_ORIGIN = -1_000_000;
const finiteBox=(b:Box)=>!!b&&[b.x,b.y,b.width,b.height].every(Number.isFinite)&&Math.abs(b.x)<=1000000&&Math.abs(b.y)<=1000000&&b.width>0&&b.height>0&&b.width<=100000&&b.height<=100000;
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
type Box = { x: number; y: number; width: number; height: number };
export type PreviewViewportOrigin = RegionRect & {
  windowSize?: { width: number; height: number };
};
export function previewCaptureRect(page: Box, clip: Box, rect: RegionRect): Box {
  if(!finiteBox(page)||!finiteBox(clip))fail();
  if (!rect || ![rect.x,rect.y,rect.width,rect.height].every(Number.isFinite) || rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 || rect.x + rect.width > 1 || rect.y + rect.height > 1) fail();
  const left = Math.ceil(page.x + rect.x * page.width), top = Math.ceil(page.y + rect.y * page.height);
  const right = Math.floor(page.x + rect.x * page.width + rect.width * page.width), bottom = Math.floor(page.y + rect.y * page.height + rect.height * page.height);
  if (left < Math.ceil(clip.x) || top < Math.ceil(clip.y) || right > Math.floor(clip.x + clip.width) || bottom > Math.floor(clip.y + clip.height)
    || right-left < 2 || bottom-top < 2 || right-left > 1920 || bottom-top > 1920) fail();
  return { x:left, y:top, width:right-left, height:bottom-top };
}
async function bounded<T>(operation: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([operation, new Promise<never>((_, reject) => { timer=setTimeout(() => reject(new RegionStateError('renderer_busy')), 3000); })]); }
  finally { clearTimeout(timer); }
}
const activeOperations=new WeakMap<WebContents,Set<Promise<unknown>>>();
async function probe<T>(sender:WebContents, operation:()=>Promise<T>):Promise<T>{
  const active=activeOperations.get(sender)||new Set<Promise<unknown>>();
  if(active.size>=2)throw new RegionStateError('renderer_busy');
  activeOperations.set(sender,active);const pending=operation();active.add(pending);
  void pending.then(()=>active.delete(pending),()=>active.delete(pending));
  return bounded(pending);
}
const identityScript = `(() => {
  const image=document.querySelector('.chat-lightbox[aria-hidden="false"] .chat-lightbox-img');
  if(image) return {path:typeof _lightboxCurrentFile==='undefined'?null:_lightboxCurrentFile?.absPath, image:true,cid:_lightboxCurrentFile?.cid,src:image.currentSrc,imageState:{scale:_scale,tx:_tx,ty:_ty},viewport:{width:innerWidth,height:innerHeight}};
  const host=document.querySelector('.chat-file-viewer-body');
  if(!host||!host.getBoundingClientRect().width||host.querySelector('textarea.ctx-viewer-editor')) return null;
  const f=host.querySelector('iframe[name="orkas-region-preview"]'),r=f?.getBoundingClientRect();
  if(f&&(f.classList.contains('chat-file-viewer-loading-resource')||getComputedStyle(f).visibility==='hidden'))return null;
  let frameClip;
  if(r){
    let left=Math.max(0,r.left),top=Math.max(0,r.top),right=Math.min(innerWidth,r.right),bottom=Math.min(innerHeight,r.bottom);
    for(let p=f.parentElement;p;p=p.parentElement){
      const css=getComputedStyle(p),box=p.getBoundingClientRect();
      if(/hidden|clip|auto|scroll/.test(css.overflowX)){left=Math.max(left,box.left);right=Math.min(right,box.left+p.clientWidth);}
      if(/hidden|clip|auto|scroll/.test(css.overflowY)){top=Math.max(top,box.top);bottom=Math.min(bottom,box.top+p.clientHeight);}
    }
    if(right<=left||bottom<=top)return null;
    frameClip={x:left,y:top,width:right-left,height:bottom-top};
  }
  return {path:typeof _viewerCurrentPath==='undefined'?null:_viewerCurrentPath,frame:!!f,frameClip,frameUrl:f?.src,viewport:{width:innerWidth,height:innerHeight},
    toolbarHeight:document.querySelector('.preview-window .chat-file-viewer.has-docked-actions')?host.getBoundingClientRect().top:0,
    offset:r?{x:r.x,y:r.y,width:r.width,height:r.height}:null};
})()`;
export async function previewIdentity(sender: WebContents,userId?:string): Promise<{path:string;cid?:string; image?:boolean; frame?:boolean; frameUrl?:string; frameClip?:Box; viewport?:{width:number;height:number}; toolbarHeight?:number; imageState?:{scale:number;tx:number;ty:number}; offset?:{x:number;y:number;width:number;height:number}}> {
  if(typeof sender.executeJavaScript!=='function')fail();
  const identity=await probe(sender,()=>sender.executeJavaScript(identityScript));
  if(!identity||typeof identity.path!=='string'||!previewFormat(identity.path)) fail();
  if(identity.image){
    let displayed=chatMediaLocalPathFromUrl(identity.src||'');
    if(!displayed){
      let url:URL;try{url=new URL(identity.src);}catch{fail();}
      if(url.protocol!=='chat-media:'||url.hostname!=='cid')fail();
      let parts:string[];try{parts=decodeURIComponent(url.pathname).replace(/^\/+/, '').split('/');}catch{fail();}
      if(parts.length!==2||parts[0]!==identity.cid)fail();
      const uid=userId||(await import('../users')).getActiveUserId();if(!uid)fail();
      const resolved=(await import('../chat_attachments')).resolveAttachmentAbsPath(uid,parts[0],parts[1]);
      if(!resolved.ok)fail();displayed=resolved.absPath;
    }
    if(path.normalize(displayed)!==path.normalize(identity.path))fail();
  }
  return identity;
}
export async function previewImageSourcePath(userId:string,sender:WebContents,cid:string):Promise<string>{
  const identity=await previewIdentity(sender,userId);
  if(!identity.image||identity.cid!==cid)fail();
  return identity.path;
}
function script(detail: boolean, page?: number, scroll=false, rect?: RegionRect, wheel?: {dx:number;dy:number;zoom:boolean}) {
  return `(() => {
    const detail=${detail},n=${page||1},go=${scroll},rect=${JSON.stringify(rect||null)},wheel=${JSON.stringify(wheel||null)};
    const image=document.querySelector('.chat-lightbox[aria-hidden="false"] .chat-lightbox-img');
    const host=document.querySelector('.chat-file-viewer-body');
    const embedded=!image&&!host;
    let targets, scroller,clip,kind;
    if(image){if(!image.complete||!image.naturalWidth)return null;targets=[image];scroller=null;clip=document.querySelector('.chat-lightbox-stage').getBoundingClientRect();kind='image';}
    else if(embedded){
      if(document.readyState!=='complete')return null;
      const sheets=Array.from(document.querySelectorAll('.sheet-content'));
      if(sheets.length){
        if(go)document.querySelector('.sheet-tab[data-sheet="'+(n-1)+'"]')?.click();
        targets=sheets.map(s=>s.querySelector('.table-wrapper')||s);const active=sheets.find(s=>s.offsetParent!==null);scroller=active?.querySelector('.table-wrapper')||active;kind='sheet';
      }else{targets=[document.documentElement];scroller=document.scrollingElement;kind='html';}
      if(!scroller)return null;clip=kind==='sheet'?scroller.getBoundingClientRect():{x:0,y:0,width:innerWidth,height:innerHeight};
    }else{
      const content=host.querySelector('.ctx-viewer-md,.chat-file-viewer-md,.chat-file-viewer-text,.delimited-preview');
      if(!content)return null;
      const candidate=content.querySelector('.delimited-preview-scroll,.chat-file-viewer-text')||content;
      const css=getComputedStyle(candidate),own=/auto|scroll/.test(css.overflowY+' '+css.overflowX);
      targets=[own?candidate:content];scroller=own?candidate:host;kind=own?'scrolltext':'text';
      clip=host.getBoundingClientRect();
      if(own){const r=candidate.getBoundingClientRect();const left=Math.max(clip.x,r.x),top=Math.max(clip.y,r.y),right=Math.min(clip.right,r.right),bottom=Math.min(clip.bottom,r.bottom);clip={x:left,y:top,width:right-left,height:bottom-top};}
    }
    if(!targets.length||targets.length>250||targets.some(t=>!t))return null;
    if(wheel){
      if(kind==='image'){if(typeof _onWheel==='function')_onWheel({deltaX:wheel.dx,deltaY:wheel.dy,ctrlKey:wheel.zoom,metaKey:false,preventDefault(){},clientX:clip.x+clip.width/2,clientY:clip.y+clip.height/2});}
      else if(!wheel.zoom)scroller.scrollBy(wheel.dx,wheel.dy);
    }
    const target=targets[n-1];
    function box(t){
      const r=t.getBoundingClientRect();
      if(kind==='html')return {x:-scrollX,y:-scrollY,width:Math.max(t.scrollWidth,innerWidth),height:Math.max(t.scrollHeight,innerHeight)};
      if(kind==='sheet'||kind==='scrolltext')return {x:r.x-t.scrollLeft,y:r.y-t.scrollTop,width:Math.max(t.scrollWidth,t.clientWidth),height:Math.max(t.scrollHeight,t.clientHeight)};
      return {x:r.x,y:r.y,width:r.width,height:r.height};
    }
    if(go&&target&&kind!=='image'){
      const b=box(target),c=clip;
      const pad=rect&&rect.width===0&&rect.height===0?0:12;
      const dx=b.x+(rect?rect.x*b.width:0)-c.x-pad,dy=b.y+(rect?rect.y*b.height:0)-c.y-pad;
      scroller.scrollBy(dx,dy);
    }
    let spans=[],styles=[];
    if(detail&&target&&kind!=='image'){
      const b=box(target),walker=document.createTreeWalker(target,NodeFilter.SHOW_TEXT);let node,visited=0,characters=0;
      while(node=walker.nextNode()){
        if(++visited>20000||(characters+=(node.textContent||'').length)>500000)return null;
        if(!node.parentElement||node.parentElement.closest('script,style,noscript,.region-inline-root')||((kind==='sheet'||kind==='scrolltext')&&node.parentElement.closest('th,.sr-only')))continue;
        const css=getComputedStyle(node.parentElement);if(css.visibility==='hidden'||css.display==='none')continue;
        for(const token of (node.textContent||'').matchAll(/\\S+/gu)){
          const range=document.createRange();range.setStart(node,token.index);range.setEnd(node,token.index+token[0].length);
          const r=range.getBoundingClientRect();
          if(r.width&&r.height)spans.push({text:token[0],x:(r.x-b.x)/b.width,y:(r.y-b.y)/b.height,width:r.width/b.width,height:r.height/b.height});
          if(spans.length>20000)return null;
        }
      }
      styles=[getComputedStyle(target).font,getComputedStyle(target).color];
    }
    if(kind==='sheet'){
      const header=scroller.scrollTop>0?scroller.querySelector('.col-header'):null;
      if(header){const r=header.getBoundingClientRect();const bottom=clip.y+clip.height;clip={x:clip.x,width:clip.width,y:Math.max(clip.y,r.bottom),height:bottom-Math.max(clip.y,r.bottom)};}
    }
    const pages=targets.map((t,i)=>t.offsetParent===null&&kind==='sheet'?{page:i+1,x:${INACTIVE_SHEET_ORIGIN},y:${INACTIVE_SHEET_ORIGIN},width:1,height:1}:{page:i+1,...box(t)});
    const scrollOrigin=(kind==='sheet'||kind==='scrolltext')&&target?{x:scroller.scrollLeft/box(target).width,y:scroller.scrollTop/box(target).height,width:0,height:0}:undefined;
    return {format:'preview',surface:kind,scrollOrigin,rotation:0,pageCount:pages.length,clip:{x:clip.x,y:clip.y,width:Math.min(clip.width,innerWidth-clip.x),height:Math.min(clip.height,innerHeight-clip.y)},pages,
      viewport:{width:innerWidth,height:innerHeight},layout:detail&&target?{width:kind==='image'?image.naturalWidth:box(target).width,height:kind==='image'?image.naturalHeight:box(target).height,spans,styles}:undefined};
  })()`;
}
function boundedGeometry(value:ViewerGeometry):boolean{
  if(!value||value.format!=='preview'||value.rotation!==0||!Number.isInteger(value.pageCount)||value.pageCount<1||value.pageCount>250||!finiteBox(value.clip)
    ||!Array.isArray(value.pages)||value.pages.length!==value.pageCount||!value.pages.every((p,i)=>p.page===i+1&&finiteBox(p)))return false;
  const layout=value.layout;
  if(layout){
    if(![layout.width,layout.height].every(n=>Number.isFinite(n)&&n>0&&n<=100000)||!Array.isArray(layout.spans)||layout.spans.length>20000)return false;
    let chars=0;
    for(const span of layout.spans){if(!span||typeof span.text!=='string'||(chars+=span.text.length)>500000||![span.x,span.y,span.width,span.height].every(n=>Number.isFinite(n)&&Math.abs(n)<=100000))return false;}
  }
  return true;
}
function trustedClip(geometry:ViewerGeometry,identity:Awaited<ReturnType<typeof previewIdentity>>):ViewerGeometry{
  const viewport=identity.viewport;if(!viewport||![viewport.width,viewport.height].every(n=>Number.isFinite(n)&&n>0&&n<=100000))fail();
  const trusted=identity.frameClip||identity.offset||{x:0,y:0,...viewport},c=geometry.clip;
  const left=Math.max(0,trusted.x,c.x),top=Math.max(0,trusted.y,c.y),right=Math.min(viewport.width,trusted.x+trusted.width,c.x+c.width),bottom=Math.min(viewport.height,trusted.y+trusted.height,c.y+c.height);
  if(right<=left||bottom<=top)fail();
  return {...geometry,clip:{x:left,y:top,width:right-left,height:bottom-top}};
}
export async function readPreviewGeometry(sender: WebContents, page?:number, scroll=false, detail=false, rect?:RegionRect, wheel?:{dx:number;dy:number;zoom:boolean}) {
  const identity=await previewIdentity(sender);
  if(/\.xls$/i.test(identity.path) && !sender.mainFrame.frames.some(f=>f.name==='orkas-region-preview'&&f.url===identity.frameUrl))fail();
  if(/\.xls$/i.test(identity.path))return trustedClip(await readLegacyGeometry(sender,identity,page,scroll,detail,rect,wheel),identity);
  let frame: WebFrameMain=sender.mainFrame;
  if(identity.frame){const f=frame.frames.find(f=>f.name==='orkas-region-preview');if(!f)fail();
    if(/\.html?$/i.test(identity.path)&&path.normalize(chatMediaLocalPathFromUrl(f.url))!==path.normalize(identity.path))fail();
    if(/\.xls[xm]?$/i.test(identity.path)&&(f.url!==identity.frameUrl||!f.url.startsWith('blob:')))fail();
    frame=f;}
  const value=await probe(sender,()=>frame.executeJavaScript(script(detail,page,scroll,rect,wheel))) as ViewerGeometry;
  const isSheet = (value as ViewerGeometry & { surface?: string })?.surface === 'sheet';
  if(/\.xls[xm]$/i.test(identity.path)&&!isSheet)fail();
  if(!boundedGeometry(value))fail();
  if(identity.offset){
    const viewport=(value as any).viewport;
    if(!viewport||![viewport.width,viewport.height].every(n=>Number.isFinite(n)&&n>0&&n<=100000))fail();
    const sx=identity.offset.width/viewport.width,sy=identity.offset.height/viewport.height;
    for (const box of [value.clip, ...value.pages]) {
      // Inactive worksheets have an offscreen placeholder in workbook order.
      // Frame transforms apply only to coordinates that belong to the viewport.
      if (isSheet && box.x === INACTIVE_SHEET_ORIGIN && box.y === INACTIVE_SHEET_ORIGIN
        && box.width === 1 && box.height === 1) continue;
      box.x = identity.offset.x + box.x * sx;
      box.y = identity.offset.y + box.y * sy;
      box.width *= sx;
      box.height *= sy;
    }
  }
  if(!boundedGeometry(value))fail();
  if(value.layout)value.layout={width:value.layout.width,height:value.layout.height,spans:value.layout.spans.map(s=>({text:s.text,x:s.x,y:s.y,width:s.width,height:s.height}))};
  return trustedClip(value,identity);
}
export function previewLayoutHash(geometry: ViewerGeometry): string {
  if(!geometry.layout)fail();
  // Scroll position never participates; dimensions and normalized glyph positions do.
  return hash(JSON.stringify(geometry.layout,(_,value)=>typeof value==='number'?Math.round(value*1e6)/1e6:value));
}
/** Only app-owned, same-frame read-only text previews have a verified Range
 * adapter. Active HTML, native PDF and embedded Office keep screenshot mode. */
async function selectedPreviewText(sender:WebContents, page:number, rect:RegionRect, geometry:ViewerGeometry, offsets:{start:number;end:number}) {
  const identity=await previewIdentity(sender);
  if(identity.frame||identity.image||page!==1||!Number.isInteger(offsets.start)||!Number.isInteger(offsets.end)
    ||offsets.start<0||offsets.end<=offsets.start||offsets.end>500000)fail();
  const result=await probe(sender,()=>sender.executeJavaScript(`(() => {
    const host=document.querySelector('.chat-file-viewer-body');
    if(!host||host.querySelector('iframe,textarea.ctx-viewer-editor,.delimited-preview'))return null;
    const root=host.querySelector('.ctx-viewer-md,.chat-file-viewer-md,.chat-file-viewer-text');
    if(!root)return null;
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT),nodes=[];let n,total=0;
    while(n=walker.nextNode()){
      if(nodes.length>=20000||(total+=n.length)>500000)return null;
      nodes.push(n);
    }
    const range=document.createRange();let cursor=0,start=false,end=false;
    for(const n of nodes){
      if(!start&&${offsets.start}>=cursor&&${offsets.start}<cursor+n.length){range.setStart(n,${offsets.start}-cursor);start=true;}
      if(${offsets.end}>cursor&&${offsets.end}<=cursor+n.length){range.setEnd(n,${offsets.end}-cursor);end=true;break;}
      cursor+=n.length;
    }
    if(!start||!end)return null;
    const b=range.getBoundingClientRect();
    return {text:range.toString(),box:{x:b.x,y:b.y,width:b.width,height:b.height}};
  })()`)) as {text:string;box:Box}|null;
  if(!result||!result.text.trim()||result.text.length>20000||!finiteBox(result.box))fail();
  const p=geometry.pages[0],b=result.box;
  const expected={x:(b.x-p.x)/p.width,y:(b.y-p.y)/p.height,width:b.width/p.width,height:b.height/p.height};
  if((['x','y','width','height'] as const).some(k=>Math.abs(expected[k]-rect[k])*((k==='x'||k==='width')?p.width:p.height)>1))fail();
  return result.text;
}
const captures=new WeakSet<WebContents>();
export async function capturePreviewRegion(sender: WebContents, page:number, rect:RegionRect, expectedLayout:string, textRange?:{start:number;end:number}) {
  if(captures.has(sender))throw new RegionStateError('renderer_busy');captures.add(sender);
  let hidden=false;
  try {
    const geometry=await readPreviewGeometry(sender,page,false,true);
    if(previewLayoutHash(geometry)!==expectedLayout)fail();
    const selectedText=textRange?await selectedPreviewText(sender,page,rect,geometry,textRange):undefined;
    const p=geometry.pages.find(p=>p.page===page);if(!p)fail();
    const clip=previewCaptureRect(p,geometry.clip,rect);
    hidden=true;await bounded(sender.executeJavaScript(`(() => {document.documentElement.classList.add('region-capturing');return new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));})()`));
    const image=await probe(sender,()=>sender.capturePage(clip));
    const png=image.resize({width:clip.width,height:clip.height,quality:'best'}).toPNG();
    if(!png.length||png.length>16*1024*1024)fail();
    const after=await readPreviewGeometry(sender,page,false,true);
    if(previewLayoutHash(after)!==expectedLayout||JSON.stringify(after.pages)!==JSON.stringify(geometry.pages))fail();
    const identity=await previewIdentity(sender);
    // Active HTML owns its JavaScript world and may replace DOM APIs. Pixels
    // remain bounded by trusted chrome; no page-script-derived text is input.
    const text=selectedText??(/\.html?$/i.test(identity.path)?'':(geometry.layout?.spans||[]).filter(s=>s.x>=rect.x&&s.y>=rect.y&&s.x+s.width<=rect.x+rect.width&&s.y+s.height<=rect.y+rect.height).map(s=>s.text).join(' '));
    if(text.length>20000)throw new RegionStateError('region_text_limit');
    // Decode once at the trusted boundary to reject invalid/empty image payloads.
    const meta = await imageMetadata(png);
    if (meta.width !== clip.width || meta.height !== clip.height) fail();
    const zoom=typeof sender.getZoomFactor==='function'?sender.getZoomFactor():1;
    // Saved without the toolbar row: this is the area to give the page back.
    const viewport=identity.viewport?{width:Math.round(identity.viewport.width*zoom),height:Math.round((identity.viewport.height-(identity.toolbarHeight||0))*zoom),zoom}:undefined;
    const viewportOrigin: PreviewViewportOrigin = { ...((geometry as any).scrollOrigin || {
      x: (geometry.clip.x - p.x) / p.width, y: (geometry.clip.y - p.y) / p.height, width: 0, height: 0,
    }) };
    if (viewport && process.platform === 'win32') {
      const { BrowserWindow } = await import('electron');
      const windowSize = BrowserWindow?.fromWebContents(sender)?.getSize();
      if (windowSize) {
        const [width, height] = windowSize;
        if (width >= 240 && width <= 7680 && height >= 240 && height <= 4320) {
          viewportOrigin.windowSize = { width, height };
        }
      }
    }
    return { png, imageHash: hash(png), text, width: clip.width, height: clip.height,
      viewport, imageState: identity.imageState, viewportOrigin };
  } finally {
    if(hidden&&!sender.isDestroyed())await bounded(sender.executeJavaScript(`document.documentElement.classList.remove('region-capturing')`)).catch(()=>{});
    captures.delete(sender);
  }
}

// The legacy XLS data preview deliberately forbids scripts. Use Chromium's
// read-only DOM snapshot, never relax that sandbox or execute code inside it.
const legacyProbes = new WeakSet<WebContents>();
async function readLegacyGeometry(sender:WebContents, identity:Awaited<ReturnType<typeof previewIdentity>>, page?:number, scroll=false, detail=false, rect?:RegionRect, wheel?:{dx:number;dy:number;zoom:boolean}):Promise<ViewerGeometry> {
  if(page && page!==1)fail();
  if(!identity.offset||!identity.frameUrl?.startsWith('blob:'))fail();
  if(legacyProbes.has(sender)||sender.debugger.isAttached())throw new RegionStateError('renderer_busy');
  legacyProbes.add(sender);
  let sessionId:string|undefined;
  try {
    sender.debugger.attach('1.3');
    const targets=await bounded(sender.debugger.sendCommand('Target.getTargets'));
    const child=targets.targetInfos.filter((t:any)=>t.type==='iframe'&&t.url===identity.frameUrl);
    if(child.length===1)sessionId=(await bounded(sender.debugger.sendCommand('Target.attachToTarget',{targetId:child[0].targetId,flatten:true}))).sessionId;
    const snapshot=async()=>{
      const data=await bounded(sender.debugger.sendCommand('DOMSnapshot.captureSnapshot',{computedStyles:[],includeDOMRects:true},sessionId));
      if(!data||!Array.isArray(data.documents)||data.documents.length>16||!Array.isArray(data.strings)||data.strings.length>100000)fail();
      const d=data.documents.find((d:any)=>data.strings[d.documentURL]===identity.frameUrl);
      if(!d||!d.layout||d.layout.nodeIndex.length>30000)fail();
      return {d,strings:data.strings};
    };
    let {d,strings}=await snapshot();
    if(scroll&&rect){
      const body=d.nodes.nodeName.findIndex((i:number)=>strings[i]==='BODY');
      if(body<0)fail();
      await bounded(sender.debugger.sendCommand('DOM.scrollIntoViewIfNeeded',{backendNodeId:d.nodes.backendNodeId[body],rect:{x:rect.x*d.contentWidth,y:rect.y*d.contentHeight,width:rect.width*d.contentWidth,height:rect.height*d.contentHeight}},sessionId));
      ({d,strings}=await snapshot());
    }
    if(wheel&&!wheel.zoom){
      sender.sendInputEvent({type:'mouseWheel',x:Math.round(identity.offset.x+identity.offset.width/2),y:Math.round(identity.offset.y+identity.offset.height/2),deltaX:-wheel.dx,deltaY:-wheel.dy});
    }
    const width=d.contentWidth,height=d.contentHeight;
    if(![width,height].every(n=>Number.isFinite(n)&&n>0&&n<=100000))fail();
    const spans:NonNullable<ViewerGeometry['layout']>['spans']=[];
    // Overflow-clipped legacy cells have no faithful text-selection oracle.
    // Keep screenshot-only evidence rather than adding hidden neighbouring rows.
    const signature=hash(JSON.stringify({bounds:d.layout.bounds,nodes:d.layout.nodeIndex}));
    return {format:'preview',rotation:0,pageCount:1,clip:{...identity.offset},pages:[{page:1,x:identity.offset.x-d.scrollOffsetX,y:identity.offset.y-d.scrollOffsetY,width,height}],...(detail?{layout:{width,height,spans,signature}}:{})};
  } finally {
    if(sender.debugger.isAttached()){
      if(sessionId)await sender.debugger.sendCommand('Target.detachFromTarget',{sessionId}).catch(()=>{});
      sender.debugger.detach();
    }
    legacyProbes.delete(sender);
  }
}
