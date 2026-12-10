import type { WebContents, WebFrameMain } from 'electron';
import { readPreviewGeometry } from './region-question-preview';
import { RegionStateError } from './region-question-state';

// Static, read-only layout probe. Document scripts receive no IPC, source IDs,
// storage access or question text. Unsupported native viewer versions fail closed.
interface ViewerWheel { dx: number; dy: number; zoom: boolean }
function probeScript(page?: number, scroll = false, text = false, input?: ViewerWheel): string {
  return `(() => {
    const page = ${JSON.stringify(page ?? null)};
    const wheel = ${JSON.stringify(input ?? null)};
    const pdf = document.querySelector('pdf-viewer');
    if (pdf) {
      // The public getter asserts before PDFium initializes. The pinned
      // viewer's nullable field lets readiness fail without a page exception.
      const viewport = pdf.viewport_;
      const dimensions = pdf.documentDimensions;
      const scroller = pdf.shadowRoot?.querySelector('#scroller');
      if (!viewport || !scroller || !dimensions?.pageDimensions?.length || dimensions.pageDimensions.length > 250
        || typeof viewport.getPageScreenRect !== 'function' || typeof viewport.getClockwiseRotations !== 'function') return null;
      if (${scroll} && page) viewport.goToPage(page - 1);
      if (wheel) {
        if (wheel.zoom) viewport.setZoom(viewport.getZoom()*Math.exp(-wheel.dy/300));
        else viewport.scrollBy({x:wheel.dx,y:wheel.dy});
      }
      const clip = scroller.getBoundingClientRect();
      const bars = viewport.documentHasScrollbars();
      const width = Math.min(clip.width, viewport.size.width - (bars.vertical ? viewport.scrollbarWidth : 0));
      const height = Math.min(clip.height, viewport.size.height - (bars.horizontal ? viewport.scrollbarWidth : 0));
      return { format:'pdf', rotation:viewport.getClockwiseRotations(), pageCount:dimensions.pageDimensions.length,
        clip:{x:clip.x,y:clip.y,width,height},
        pages:dimensions.pageDimensions.map((_, index) => {
          const r=viewport.getPageScreenRect(index);
          return {page:index+1,x:r.x+clip.x,y:r.y+clip.y,width:r.width,height:r.height};
        }) };
    }
    const slides=Array.from(document.querySelectorAll('.main > .slide-container .slide'));
    const sheets=Array.from(document.querySelectorAll('.sheet-content'));
    const format=slides.length?'pptx':sheets.length?'xlsx':'docx';
    const pages=slides.length?slides:sheets.length?sheets.map(s=>s.querySelector('table')):Array.from(document.querySelectorAll('.page'));
    if (!pages.length || pages.length > 250 || pages.some(p=>!p)
      || (format==='docx' && typeof window._wordPaginate !== 'function')) return null;
    if (${scroll} && page && format==='xlsx') {
      const sheet=sheets[page-1], tab=document.querySelector('.sheet-tab[data-sheet="'+(page-1)+'"]');
      if(!sheet||!tab) return null;
      tab.click();
    }
    const activeSheet=sheets.find(s=>s.offsetParent!==null);
    const scroller=format==='pptx'?document.querySelector('.main'):format==='xlsx'?activeSheet?.querySelector('.table-wrapper'):null;
    if (wheel && !wheel.zoom) (scroller||window).scrollBy(wheel.dx,wheel.dy);
    const target=page ? pages[page-1] : null;
    if (${scroll} && target) target.scrollIntoView({block:'start',behavior:'instant'});
    let layout;
    if (${text} && target) {
      const r=target.getBoundingClientRect(), width=target.offsetWidth, height=target.offsetHeight;
      let scaleX=1, scaleY=1;
      for(let node=target;node;node=node.parentElement){
        const style=getComputedStyle(node), zoom=style.zoom==='normal'?1:Number(style.zoom||1);
        const matrix=new DOMMatrixReadOnly(style.transform==='none'?undefined:style.transform);
        if(!matrix.is2D||Math.abs(matrix.b)>.000001||Math.abs(matrix.c)>.000001) return null;
        scaleX*=matrix.a*zoom;scaleY*=matrix.d*zoom;
      }
      // The original Word viewer fits pages with a uniform CSS transform.
      // Compare canonical layout units, not its current screen scale. A reflow
      // still changes the independently checked text positions/page dimensions.
      if (![scaleX,scaleY].every(Number.isFinite) || scaleX<.05 || scaleX>20
        || Math.abs(scaleX-scaleY)>.001
        || Math.abs(r.width/scaleX-width)>1 || Math.abs(r.height/scaleY-height)>1) return null;
      const walker=document.createTreeWalker(target,NodeFilter.SHOW_TEXT), spans=[];
      let n, visited=0, characters=0;
      while ((n=walker.nextNode())) {
        if (++visited>20000 || (characters+=(n.textContent||'').length)>100000) return null;
        if (!n.parentElement || n.parentElement.closest('script,style')
          || (format==='xlsx' && n.parentElement.closest('th,.sr-only'))) continue;
        for (const token of (n.textContent||'').matchAll(/\\S+/gu)) {
          const range=document.createRange(); range.setStart(n,token.index);range.setEnd(n,token.index+token[0].length);
          const box=range.getBoundingClientRect();
          if(box.width>0&&box.height>0) spans.push({text:token[0],x:(box.left-r.left)/(scaleX*width),y:(box.top-r.top)/(scaleY*height),width:box.width/(scaleX*width),height:box.height/(scaleY*height)});
          if(spans.length>20000) return null;
        }
      }
      layout={width,height,spans};
    }
    const clip=scroller?scroller.getBoundingClientRect():{x:0,y:0,width:document.documentElement.clientWidth,height:document.documentElement.clientHeight};
    let left=clip.x, top=clip.y;
    const right=clip.x+(scroller?scroller.clientWidth:clip.width), bottom=clip.y+(scroller?scroller.clientHeight:clip.height);
    // Sticky sheet headers are drawn above different underlying cells after a
    // scroll. Never let their screen pixels acquire those cells' coordinates.
    if(format==='xlsx'&&scroller){
      const header=scroller.scrollTop>0?activeSheet.querySelector('.col-header'):null;
      if(header){const r=header.getBoundingClientRect();if(r.width&&r.height)top=Math.max(top,Math.min(bottom,r.bottom));}
      const row=scroller.scrollLeft>0?activeSheet.querySelector('.row-header'):null;
      if(row){const r=row.getBoundingClientRect();if(r.width&&r.height)left=Math.max(left,Math.min(right,r.right));}
    }
    // Inactive sheets have no screen rectangle. Keep their stable identity but
    // place them outside the clip until native navigation makes them visible.
    return {format,rotation:0,pageCount:pages.length,clip:{x:left,y:top,width:right-left,height:bottom-top},layout,
      pages:pages.map((p,index)=>{const r=p.getBoundingClientRect();return p.offsetParent===null
        ?{page:index+1,x:-1000000,y:-1000000,width:1,height:1}
        :{page:index+1,x:r.x,y:r.y,width:r.width,height:r.height};})};
  })()`;
}

export interface ViewerGeometry {
  format: 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'preview'; rotation: number; pageCount: number;
  clip: { x: number; y: number; width: number; height: number };
  pages: { page: number; x: number; y: number; width: number; height: number }[];
  layout?: { width: number; height: number; signature?:string; spans: { text: string; x: number; y: number; width: number; height: number }[] };
}
export function validViewerGeometry(value: unknown): value is ViewerGeometry {
  const v = value as ViewerGeometry;
  const box = (b: ViewerGeometry['clip']) => b && [b.x,b.y,b.width,b.height].every(Number.isFinite)
    && b.width > 0 && b.height > 0 && b.width <= 100000 && b.height <= 100000;
  return !!v && ['pdf','docx','xlsx','pptx','preview'].includes(v.format) && Number.isInteger(v.rotation) && v.rotation >= 0 && v.rotation <= 3
    && Number.isInteger(v.pageCount) && v.pageCount > 0 && v.pageCount <= 250 && box(v.clip)
    && Array.isArray(v.pages) && v.pages.length === v.pageCount && v.pages.every((p,i) => p.page === i+1 && box(p));
}

const activeProbes = new WeakMap<WebContents, Set<Promise<unknown>>>();
function documentFrame(sender: WebContents, canonical=false): WebFrameMain {
  // Only the direct, chrome-created original document iframe is eligible. Do
  // not scan arbitrary user HTML/app frames for look-alike page classes.
  const parent = sender.mainFrame.frames.find(frame => frame.name === 'orkas-region-document' || (canonical && frame.name === 'orkas-region-preview'));
  if (!parent) throw new RegionStateError('region_unlocatable');
  const pdf = parent.frames.find(frame => frame.url.startsWith('chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'));
  return pdf || parent;
}
export async function readViewerGeometry(sender: WebContents, page?: number, scroll = false, text = false, wheel?: ViewerWheel, canonical=false): Promise<ViewerGeometry> {
  const active = activeProbes.get(sender) || new Set<Promise<unknown>>();
  if (active.size >= 2) throw new RegionStateError('renderer_busy');
  activeProbes.set(sender, active);
  let frame: WebFrameMain;
  try { frame = documentFrame(sender,canonical); } catch { return readPreviewGeometry(sender, page, scroll, text, undefined, wheel); }
  const operation = frame.executeJavaScript(probeScript(page, scroll, text, wheel));
  active.add(operation);
  const release = () => { active.delete(operation); };
  void operation.then(release, release);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([operation, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new RegionStateError('renderer_busy')), 2000);
    })]);
    if (!validViewerGeometry(value)) throw new RegionStateError('region_unlocatable');
    return value;
  } finally { clearTimeout(timer); }
}

export function sameWordLayout(actual: ViewerGeometry['layout'], expected: {width:number;height:number;text:NonNullable<ViewerGeometry['layout']>['spans']}) {
  if (!actual || actual.width !== expected.width || actual.height !== expected.height
    || !Array.isArray(actual.spans) || actual.spans.length !== expected.text.length) return false;
  return actual.spans.every((span,i) => {
    const other = expected.text[i];
    return span.text === other.text && ['x','y','width','height'].every(k =>
      Math.abs(span[k as 'x'] - other[k as 'x']) < 0.0001);
  });
}
