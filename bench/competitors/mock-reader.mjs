/**
 * A small, well-behaved web reader used to prove the probe. Each flaw switches on one defect the probe must catch:
 *   slow   first page image arrives 1 s late        shift  a banner pushes the page down after load
 *   flash  chapter turns pass through a white page  blank  strip segments appear 600 ms after scrolling into view
 */
import http from 'node:http';
import { pngSize } from '../fixtures/lib/png.ts';
import { readZip } from '../fixtures/lib/zip.ts';

const imagesOf = (cbz) => [...readZip(cbz)].filter(([name]) => name.endsWith('.png')).map(([, data]) => data);

const shell = (body, script) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style>html{background:#000;color:#ddd;overflow-anchor:none}body{margin:0;font:18px/1.6 serif}img{display:block}</style>
${body}<script>${script}</script>`;

export async function startMockReader({ manga, webtoon, epub, flaws = [] }) {
  const books = { manga: imagesOf(manga), webtoon: imagesOf(webtoon) };
  const chapters = [...readZip(epub)].filter(([name]) => /chapter-\d+\.xhtml$/.test(name)).map(([, data]) => /<body>([\s\S]*)<\/body>/.exec(data.toString())[1]);
  const has = (flaw) => flaws.includes(flaw);

  const pages = {
    '/manga': () => shell(
      '<img id="page" src="/image/manga/0" style="width:100vw;height:100vh;object-fit:contain">',
      `let n=0;const next=new Image();next.src='/image/manga/1';
       addEventListener('keydown',async(e)=>{if(e.key!=='ArrowLeft'||n+1>=${books.manga.length})return;n++;
         const i=new Image();i.src='/image/manga/'+n;await i.decode();page.src=i.src;new Image().src='/image/manga/'+(n+1)});`,
    ),
    // Every segment has its final size from the start and is drawn at screen resolution, so scrolling only moves pixels.
    '/webtoon': () => shell(
      books.webtoon.map((png) => {
        const { w, h } = pngSize(png);
        return `<canvas style="display:block;width:100vw;aspect-ratio:${w}/${h}${has('blank') ? ';opacity:0' : ''}"></canvas>`;
      }).join(''),
      `document.querySelectorAll('canvas').forEach(async(c,n)=>{const i=new Image();i.src='/image/webtoon/'+n;await i.decode();
         const r=c.getBoundingClientRect();c.width=r.width;c.height=r.height;const d=c.getContext('2d');d.imageSmoothingQuality='high';d.drawImage(i,0,0,c.width,c.height)});
       ${has('shift') ? "setTimeout(()=>{const b=document.createElement('div');b.style.height='200px';document.body.prepend(b)},400);" : ''}
       ${has('blank') ? "const o=new IntersectionObserver(es=>es.forEach(e=>{if(e.isIntersecting)setTimeout(()=>e.target.style.opacity=1,600)}));document.querySelectorAll('canvas').forEach(c=>o.observe(c));" : ''}`,
    ),
    '/epub': () => shell(
      `<main id="text" style="padding:24px">${chapters[0]}</main>`,
      `let n=0;addEventListener('keydown',async(e)=>{if(e.key!=='ArrowRight')return;const html=await(await fetch('/chapter/'+(++n))).text();
         ${has('flash') ? "document.documentElement.style.background='#fff';text.style.visibility='hidden';await new Promise(r=>setTimeout(r,150));document.documentElement.style.background='';text.style.visibility='';" : ''}
         text.innerHTML=html;scrollTo(0,0)});`,
    ),
  };

  const server = http.createServer(async (request, response) => {
    const [, kind, book, index] = request.url.split('/');
    const page = pages[request.url];
    const image = kind === 'image' ? books[book]?.[Number(index)] : undefined;
    const chapter = kind === 'chapter' ? chapters[Number(book)] : undefined;
    if (image && has('slow') && index === '0') await new Promise((resolve) => setTimeout(resolve, 1000));
    if (page) response.setHeader('content-type', 'text/html; charset=utf-8').end(page());
    else if (image) response.setHeader('content-type', 'image/png').end(image);
    else if (chapter) response.end(chapter);
    else response.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    stop: () => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }),
  };
}
