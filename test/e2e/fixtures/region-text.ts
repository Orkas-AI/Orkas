import { expect, type Page } from '@playwright/test';

// Textarea focus exposes its own Selection in Chromium. Compare persisted
// highlights with an independent DOM Range oracle instead of that input range.
export async function expectSelectedText(page:Page,text:string,endText=text,context='') {
  await expect.poll(()=>page.evaluate(({text,endText,context})=>{
    const root=document.querySelector('.ctx-viewer-md,.chat-file-viewer-md,.chat-file-viewer-text')!;
    const all=root.textContent||'',start=all.indexOf(text,all.indexOf(context)),end=all.indexOf(endText,start)+endText.length;
    if(start<0||end<=start)return 1000;
    const w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT),r=document.createRange();let n:Node|null,pos=0,found=false;
    while(n=w.nextNode()){
      const len=n.textContent?.length||0;
      if(!found&&start>=pos&&start<pos+len){r.setStart(n,start-pos);found=true;}
      if(end>pos&&end<=pos+len){r.setEnd(n,end-pos);break;}
      pos+=len;
    }
    const expected=Array.from(r.getClientRects()).filter(b=>b.width>0&&b.height>0);
    const actual=Array.from(document.querySelectorAll('.region-question-highlight.is-text')).map(el=>el.getBoundingClientRect());
    if(actual.length!==expected.length)return 1000;
    return Math.max(0,...expected.flatMap((b,i)=>['x','y','width','height'].map(k=>Math.abs(b[k as 'x']-actual[i][k as 'x']))));
  },{text,endText,context})).toBeLessThan(1);
}
