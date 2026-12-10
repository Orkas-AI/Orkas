import { expect, it, vi } from 'vitest';
import { readViewerGeometry, sameWordLayout, validViewerGeometry } from '../../../../src/main/features/group_chat/region-question-viewer';

it('accepts complete bounded viewer geometry but rejects missing pages and nonfinite or collapsed frames', () => {
  const g = {format:'pdf',rotation:0,pageCount:1,clip:{x:0,y:56,width:800,height:600},pages:[{page:1,x:120,y:-30,width:400,height:500}]};
  expect(validViewerGeometry(g)).toBe(true);
  expect(validViewerGeometry({...g,pageCount:2})).toBe(false);
  expect(validViewerGeometry({...g,pages:[{...g.pages[0],width:NaN}]})).toBe(false);
  expect(validViewerGeometry({...g,pages:[{...g.pages[0],page:2}]})).toBe(false);
  expect(validViewerGeometry({...g,rotation:4})).toBe(false);
});
it('refuses changed Word layout rather than applying old rectangles to a reflowed paragraph', () => {
  const span={text:'Independent paragraph',x:.1,y:.2,width:.3,height:.02};
  const expected={width:816,height:1056,text:[span]};
  const actual={width:816,height:1056,spans:[{...span}]};
  expect(sameWordLayout(actual,expected)).toBe(true);
  expect(sameWordLayout({...actual,spans:[{...span,y:.25}]},expected)).toBe(false);
  expect(sameWordLayout({...actual,spans:[{...span,text:'Different paragraph'}]},expected)).toBe(false);
  expect(sameWordLayout({...actual,width:800},expected)).toBe(false);
  expect(sameWordLayout(undefined,expected)).toBe(false);
});

it('bounds stalled native probes and never queues unlimited work after a timeout', async () => {
  vi.useFakeTimers();
  try {
    let release!: (value: unknown) => void;
    const geometry={format:'pdf',rotation:0,pageCount:1,clip:{x:0,y:56,width:800,height:600},pages:[{page:1,x:120,y:0,width:400,height:500}]};
    const run=vi.fn(()=>new Promise(resolve=>{release=resolve;}));
    const sender={mainFrame:{frames:[{name:'orkas-region-document',frames:[],executeJavaScript:run}]}} as any;
    const first=readViewerGeometry(sender).catch(e=>e.code);
    const second=readViewerGeometry(sender).catch(e=>e.code);
    await expect(readViewerGeometry(sender)).rejects.toMatchObject({code:'renderer_busy'});
    await vi.advanceTimersByTimeAsync(2000);
    expect(await first).toBe('renderer_busy');expect(await second).toBe('renderer_busy');
    await expect(readViewerGeometry(sender)).rejects.toMatchObject({code:'renderer_busy'});
    expect(run).toHaveBeenCalledTimes(2);
    release(geometry);await Promise.resolve();
    run.mockImplementation(()=>Promise.resolve(geometry));
    await expect(readViewerGeometry(sender)).resolves.toEqual(geometry);
  } finally { vi.useRealTimers(); }
});

it('refuses arbitrary document/app frames instead of executing a layout probe in them', async () => {
  const run=vi.fn();
  const sender={mainFrame:{frames:[{name:'user-app',executeJavaScript:run,frames:[]}]}} as any;
  await expect(readViewerGeometry(sender)).rejects.toMatchObject({code:'region_unlocatable'});
  expect(run).not.toHaveBeenCalled();
});
