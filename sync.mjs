import { chromium } from 'playwright-core';

const UID = '1048135385';
const SPACE = 'https://space.bilibili.com/' + UID + '/dynamic';
const CARD = '.bili-dyn-item';
const TIME = '.bili-dyn-time';
const ID = /^\d{15,22}$/;
const LIMIT = 8;
const clean = v => typeof v === 'string' ? v.trim().slice(0, 5000) : '';
const compact = str => str.replace(/\s+/g, '').toLowerCase();
const validTime = t => Number.isSafeInteger(t) && t >= Date.UTC(2024, 6, 1) && t <= Date.now() + 60_000;
const videoId = s => /^BV[a-zA-Z0-9]{10}$/.test(s || '') ? s : undefined;
const durationText = s => /^(?:\d{1,3}:)?\d{1,2}:\d{2}$/.test(s || '') ? s : undefined;
function imageData(im) {
  try {
    const u = new URL(im.url || im.src, 'https://i0.hdslb.com');
    if (!/^i\d+\.hdslb\.com$/.test(u.hostname) || u.port || u.username || u.password ||
        !/^https?:$/.test(u.protocol) || !u.pathname.startsWith('/bfs/')) return null;
    const path = u.pathname.split('@')[0];
    return { url: 'https://' + u.hostname + path, width: Number(im.width) || 0, height: Number(im.height) || 0 };
  } catch { return null; }
}

// Only the outer post belongs to the space owner. The quoted post, comments
// and view counts must not determine the publication date or weekly timetable.
function fromFeed(row) {
  const m = row?.modules, a = m?.module_author, dyn = m?.module_dynamic;
  const id = row?.id_str, ts = Number(a?.pub_ts) * 1000;
  if (typeof id !== 'string' || !ID.test(id) || !validTime(ts) || row.visible === false ||
      String(a?.mid) !== UID || !dyn || row.type === 'DYNAMIC_TYPE_LIVE_RCMD') return null;
  const major = dyn.major || {}, archive = major.archive;
  const text = [...new Set([dyn.desc?.text, major.opus?.title, major.opus?.summary?.text, archive?.title]
    .map(clean).filter(Boolean))].join('\n').slice(0, 5000);
  const pictures = major.draw?.items || major.opus?.pics || [];
  return { id, ts, text, video: videoId(archive?.bvid), duration: durationText(archive?.duration_text),
    pinned: m.module_tag?.text === '置顶', images: pictures.slice(0, 9).map(imageData).filter(Boolean) };
}

function watchFeed(page) {
  const responses = [];
  page.on('response', r => {
    const url = new URL(r.url());
    if (url.hostname !== 'api.bilibili.com' || !url.pathname.endsWith('/web-dynamic/v1/feed/space') ||
        url.searchParams.get('host_mid') !== UID) return;
    responses.push(r.json().then(body => ({status:r.status(), body}), () => ({status:r.status()})));
  });
  return async () => {
    const result = new Map();
    for (const {status, body} of await Promise.all(responses)) {
      if (status !== 200 || body?.code !== 0 || !Array.isArray(body?.data?.items))
        throw Error('Public feed unavailable: HTTP ' + status + ', code ' + Number(body?.code));
      for (const item of body.data.items) {
        const post = fromFeed(item);
        if (post) result.set(post.id, post);
      }
    }
    return result;
  };
}

async function checkAccess(page) {
  const denied = await page.evaluate(() => {
    if (/访问受限|安全验证|验证码|风控|登录页面|出错啦|访问被拒绝|^412/.test(document.title)) return true;
    const challenge = '.geetest_panel,.geetest_box,.bili-mini-login,.bili-login-dialog,.bili-captcha';
    return [...document.querySelectorAll(challenge)].some(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden');
  });
  if (denied) throw Error('Public page needs verification or sign-in');
}

async function waitCards(page) {
  await checkAccess(page);
  await page.locator(CARD).first().waitFor({state:'visible', timeout:15_000});
  await checkAccess(page);
  await page.addStyleTag({content: '.bili-dyn-item__footer,.bili-dyn-item__action,.bili-dyn-item__more,.bili-dyn-item__interaction,.bili-dyn-item__comment {display:none!important}'});
}

async function navigate(page, address) {
  const response = await page.goto(address, {waitUntil:'domcontentloaded',timeout:25_000});
  if (!response?.ok()) throw Error('Public page HTTP ' + response?.status());
  await waitCards(page);
}

function permalink(s) {
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || !['t.bilibili.com','www.bilibili.com','m.bilibili.com'].includes(u.hostname)) return '';
    return u.pathname.match(/^\/(?:opus\/|dynamic\/)?(\d{15,22})\/?$/)?.[1] || '';
  } catch { return ''; }
}

// DOM fallback for a server-rendered space. Read visible content, not component
// internals, account cookies, storage or inline scripts.
function inspectCard(el) {
  const outer = selector => [...el.querySelectorAll(selector)].filter(e =>
    !e.closest('.bili-dyn-item__orig,.bili-dyn-forward__orig'));
  const text = s => outer(s)[0]?.innerText?.trim() || '';
  const time = outer('.bili-dyn-time')[0];
  const author = text('.bili-dyn-title__text,.bili-dyn-item__author,.bili-dyn-title__name');
  const link = outer('.bili-dyn-item__avatar a[href*="space.bilibili.com/"],.bili-dyn-title a[href*="space.bilibili.com/"]')[0];
  const t = time?.closest('a[href]') || time?.querySelector('a[href]');
  const pics = outer('.bili-dyn-item__body img').filter(i => i.width >= 96 && i.height >= 70);
  const video = outer('a[href*="/video/BV"]')[0]?.href.match(/\/video\/(BV\w{10})/)?.[1];
  return {
    id: el.getAttribute('data-did') || el.closest('[data-dynamic-id]')?.getAttribute('data-dynamic-id') || '',
    href: t?.href || '', author, uid: link?.href.match(/space\.bilibili\.com\/(\d+)/)?.[1] || '',
    date: time?.title || time?.innerText || '', pinned: text('.bili-dyn-item__tag').includes('置顶'),
    text: [text('.bili-rich-text,.bili-dyn-content__text'),text('.bili-dyn-card-video__title')].filter(Boolean).join('\n'),
    video, duration: text('.bili-dyn-card-video__duration'),
    pics: pics.map(i => ({src:i.currentSrc || i.src,width:i.naturalWidth,height:i.naturalHeight})),
  };
}

function fromDOM(data, id) {
  const match = data.date.match(/(20\d\d)[年./-](\d\d?)[月./-](\d\d?)日?\s+(\d\d?):(\d\d)/);
  if (!match || !ID.test(id)) return null;
  const [,year,month,day,hour,minute] = match;
  const ts = Date.UTC(+year,+month-1,+day,+hour-8,+minute);
  if (!validTime(ts)) return null;
  return {id, ts, text: clean(data.text), pinned:data.pinned, video:videoId(data.video),
    duration:durationText(data.duration), images:data.video ? [] : data.pics.map(imageData).filter(Boolean)};
}

function isHarei(meta) {
  return meta.uid ? meta.uid === UID : compact(meta.author).includes('花礼harei');
}

async function captureCard(card) {
  await card.scrollIntoViewIfNeeded();
  const index = await card.evaluate(async el => {
    const images = [...el.querySelectorAll('.bili-dyn-item__body img')];
    const media = images.filter(i => i.width >= 96 && i.height >= 70);
    await Promise.race([Promise.all(media.map(i => i.decode().catch(() => {}))),
      new Promise(resolve => setTimeout(resolve, 6500))]);
    if (media.some(i => !i.complete || i.naturalWidth < 16)) throw Error('Incomplete public media');
    return media.length ? images.indexOf(media[0]) : -1;
  });
  const box = await card.boundingBox();
  if (!box || box.width < 250 || box.height < 70 || box.height > 4800) throw Error('Invalid public card dimensions');
  const options = {type:'jpeg', quality:88, animations:'disabled', timeout:10_000};
  const shot = await card.screenshot(options);
  const cover = index < 0 ? undefined : await card.locator('.bili-dyn-item__body img').nth(index).screenshot(options);
  return {shot, cover};
}

function uniqueCard(post, cards) {
  const matches = cards.filter(({data}) => {
    const id = data.id || permalink(data.href);
    if (id) return id === post.id;
    if (post.video && data.video) return post.video === data.video;
    if (post.images.length && data.pics.some(im => {
      const src = imageData(im)?.url;
      return src && post.images.some(image => image.url === src);
    })) return true;
    const a = compact(post.text), b = compact(data.text);
    return a.length > 3 && b.length > 3 && (a === b ||
      (Math.min(a.length, b.length) >= 12 && (a.startsWith(b) || b.startsWith(a))));
  });
  return matches.length === 1 ? matches[0].card : null;
}

// A detail page supplies the full publication date when the space only shows
// “x minutes ago”. The normal Bilibili timestamp link opens a separate tab.
async function detail(context, id, entry, use) {
  let tab;
  try {
    if (id) {
      tab = await context.newPage();
      await navigate(tab, 'https://t.bilibili.com/' + id);
    } else {
      const time = entry.card.locator(TIME).first();
      if (!await time.count()) throw Error('Missing public timestamp');
      [tab] = await Promise.all([entry.card.page().waitForEvent('popup', {timeout:12_000}),time.click()]);
      await tab.waitForLoadState('domcontentloaded');
      await waitCards(tab);
    }
    const actual = permalink(tab.url());
    if (!actual || id && id !== actual) throw Error('Unexpected post URL');
    const card = tab.locator(CARD).first();
    const meta = await card.evaluate(inspectCard);
    if (!isHarei(meta) || (meta.id && meta.id !== actual)) throw Error('Unverified post author or ID');
    return await use(actual, meta, card);
  } finally { await tab?.close(); }
}

async function collect(page, known) {
  const getRows = watchFeed(page);
  await navigate(page, SPACE);
  if (new URL(page.url()).origin !== 'https://space.bilibili.com' ||
     !new URL(page.url()).pathname.startsWith('/' + UID + '/')) throw Error('Unexpected public space URL');
  const feed = await getRows();
  const raw = await page.locator('.bili-dyn-list__item > .bili-dyn-item').all();
  const cards = [];
  for (const card of raw.slice(0, 20)) {
    const data = await card.evaluate(inspectCard);
    if (isHarei(data)) cards.push({data, card});
  }
  if (!cards.length) throw Error('No public cards from the expected owner');
  const posts = [];
  let added = 0;
  if (feed.size) {
    for (const post of [...feed.values()].sort((a,b) => b.ts - a.ts)) {
      if (!known.has(post.id) && post.ts >= Date.parse('2026-12-31T06:55:00+08:00')) {
        if (added >= LIMIT) continue;
        const card = uniqueCard(post, cards);
        const jpeg = card ? await captureCard(card) :
          await detail(page.context(), post.id, null, (_, __, card) => captureCard(card));
        Object.assign(post, jpeg);
        added++;
      }
      posts.push(post);
    }
  } else {
    for (const entry of cards) {
      const p = await detail(page.context(), permalink(entry.data.href), entry, async (id, meta, card) => {
        const post = fromDOM(meta, id);
        if (!post) throw Error('Could not verify publication date');
        post.pinned = entry.data.pinned;
        if (!known.has(id) && post.ts >= Date.parse('2026-12-31T06:55:00+08:00')) {
          Object.assign(post, await captureCard(card));
          post.images = post.video ? [] : (await card.evaluate(inspectCard)).pics.map(imageData).filter(Boolean);
          added++;
        }
        return post;
      });
      posts.push(p);
      if (added >= LIMIT || (!p.pinned && known.has(p.id))) break;
    }
  }
  await checkAccess(page);
  await getRows();
  if (!posts.some(p => !p.pinned)) throw Error('No public timeline posts');
  posts.sort((a,b) => b.ts - a.ts);
  return {latest:posts[0].id, posts};
}

// Run in a fresh, logged-out Chrome profile. Do not pass workflow credentials,
// browser profiles, saved state or cookies to the browser process.
export async function capture(known = []) {
  const browser = await chromium.launch({
    channel:'chrome', headless:true, chromiumSandbox:true,
    env:{HOME:'/tmp',PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8'}
  });
  try {
    const context = await browser.newContext({
      viewport:{width:1366,height:1080},deviceScaleFactor:1,locale:'zh-CN',timezoneId:'Asia/Shanghai'
    });
    context.setDefaultTimeout(12_000);
    const page = await context.newPage();
    return await collect(page, new Set(known.map(String)));
  } finally { await browser.close(); }
}

// All dates are civil days in Asia/Shanghai. The publishing timestamp, never
// the time of this poll, anchors yearless ranges and unlabelled posters.
const DAY = 86400000;
const iso = t => new Date(t).toISOString().slice(0, 10);
const date = (y, m, d) => {
  const t = Date.UTC(y, m - 1, d);
  return new Date(t).getUTCMonth() === m - 1 && d > 0 ? t : NaN;
};
const label = /(?:周[表历]|周播表|周[日行]程表?|周(?:的)?(?:直播|开播)(?:时间)?(?:表|安排|计划|日程|排期)|(?:本|这|下|一)周(?:的)?(?:排期|安排|时间表)|直播(?:周计划|周安排|周日程|礼拜表)|礼拜表|weekly(?:schedule|plan))/i;
const negative = /(?:不发|不出|没[有做画]?|无|鸽了?|不做|还在做|迟点发|晚点发|明天发|稍后发|什么时候发|求|蹲|等|催)(?:本周|这周|下周|新的?|一张|了)?(?:直播)?(?:周表|周播表|周日程|周安排)|(?:周表|周播表|周日程|周安排)(?:呢|吗|在哪|何时|什么时候|怎么还|发了没|还没|没有|没做|没画|没发|作废|取消|鸽|暂时不|下次|晚点|明天发|稍后|推迟|延期|待定|[?？])|(?:上周|上星期|上个礼拜|去年的?|往期|以前)(?:的)?(?:直播)?(?:周表|周播表|周日程|周安排)/;
// Referencing an existing poster in a delay/cancellation notice is not a
// new poster. Do not turn the attached reaction image into a schedule.
const mention = /(?:照着?|见|以|看|按照|根据|原定|原来的?|之前的?|昨天的?|过去的?|旧的?|如|参考|翻|对照|按|问|请问|有|会有|等着|等下|期待)(?:本周|这周|下周|新的?)?(?:直播)?(?:周表|周播表|周日程|周安排)(?:上|里|[吗呢呀]?\?|了吗|为准|的|$)|(?:周表|周播表|周日程|周安排)(?:有变|为准|上(?!新|来|线|传)|里|去哪|还没|要等|等会|会有|写的|说的|定的|怎么|有吗|延后|之后发|稍晚发|还在|不发|做不|出来了吗|有改动|做完了吗)/;
function dates(s, ts) {
  const day = Math.floor((ts + 8 * 3600000) / DAY) * DAY;
  const y = new Date(day).getUTCFullYear();
  const range = /(?:^|[^0-9])(?:(20\d\d)[年./-])?(\d{1,2})[月./-](\d{1,2})[号日]?(?:\(?周[一二三四五六日天]\)?)?(?:至|到|[~〜—–－-]+)(?:(20\d\d)[年./-])?(?:(\d{1,2})[月./-])?(\d{1,2})[号日]?(?!\d)/g;
  const spans = [...s.matchAll(range)];
  if (spans.length) {
    if (spans.length !== 1) return null;
    const [, sy, sm, sd, ey, em, ed] = spans[0];
    const m = +sm, n = em ? +em : +ed < +sd ? m % 12 + 1 : m;
    for (const year of sy ? [+sy] : [y, y - 1, y + 1]) {
      const start = date(year, m, +sd), end = date(ey ? +ey : year + Number(n < m), n, +ed);
      const length = (end - start) / DAY;
      if (length >= 4 && length <= 7 && start <= day + 14 * DAY && end >= day - DAY)
        return {start: iso(start), end: iso(end)};
    }
    return null; // An invalid or historical date must not become a guessed week.
  }
  const weekday = (new Date(day).getUTCDay() + 6) % 7;
  const next = /下(?:一)?周|下个?礼拜|下星期/.test(s);
  const thisWeek = /本周|这(?:一)?周|这个?礼拜|这星期/.test(s);
  if ((next && thisWeek) || /上周|上个?礼拜|上星期|往期|回顾|复盘|补档|下下周/.test(s)) return null;
  const start = day - weekday * DAY + (next || (!thisWeek && weekday >= 5) ? 7 * DAY : 0);
  return {start: iso(start), end: iso(start + 6 * DAY), inferred: true};
}

function posterIndex(images, s) {
  const hint = /(?:周表|周播表|周日程|周安排)(?:在|见|是|放在)?(?:图|p)([一二三四五六七八九1-9])|(?:图|p)([一二三四五六七八九1-9])(?:是|为)?(?:本周|下周)?(?:周表|周播表|周日程|周安排)/i.exec(s);
  const number = hint && (hint[1] || hint[2]);
  const index = number && (/^[1-9]$/.test(number) ? Number(number) - 1 : '一二三四五六七八九'.indexOf(number));
  const candidates = [];
  images.forEach((im, i) => {
    if (!im?.url || (hint && i !== index)) return;
    const w = +im.width, h = +im.height;
    if (w && h && (Math.max(w,h) < 400 || Math.min(w,h) < 180)) return;
    candidates.push({i, landscape: w / h >= 1.35 && w / h <= 2.15});
  });
  if (candidates.length === 1) return candidates[0].i;
  const wide = candidates.filter(c => c.landscape);
  return wide.length === 1 ? wide[0].i : -1;
}

export function selectPoster(posts, current, nowMs = Date.now()) {
  let best = current || null;
  // Sorting makes the result independent of source ordering, including pins.
  const ordered = Array.isArray(posts) ? posts.filter(p => Number.isFinite(p?.ts)).sort((a,b) => a.ts - b.ts) : [];
  for (const p of ordered) {
    if (!p.id || p.ts < 946684800000 || p.ts > nowMs || !Array.isArray(p.images) || !p.images.length) continue;
    const s = String(p.text || '').slice(0, 5000).normalize('NFKC').replace(/\s+/g, '');
    if (!label.test(s) || negative.test(s) || mention.test(s)) continue;
    const span = dates(s, p.ts);
    if (!span) continue;
    const imgIndex = posterIndex(p.images, s);
    if (imgIndex < 0) continue;
    const id = String(p.id);
    if (best) {
      if (id === best.id && !(best.inferred && !span.inferred)) continue;
      if (id !== best.id && (p.ts <= best.ts || span.start < best.start)) continue;
    }
    best = {id, ts:p.ts, imgIndex, ...span};
  }
  return best;
}


const site = 'https://harei-window.satinyfancy64.chatgpt.site/api/harei/';
const endpoint = site+'publish';
const timeout = (ms=15000) => ({signal:AbortSignal.timeout(ms),redirect:'error'});
async function status() {
  const r=await fetch(site+'status',{...timeout(),cache:'no-store'});
  if (!r.ok) throw Error('Status HTTP '+r.status);
  const data=await r.json();
  if (!Array.isArray(data.known)||!ID.test(data.latest?.id)||!data.revision) throw Error('Missing site state');
  return data;
}
async function identity() {
  const u=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  u.searchParams.set('audience',endpoint);
  const response=await fetch(u,{...timeout(),headers:{Authorization:'Bearer '+process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}});
  if(!response.ok)throw Error('OIDC request failed: '+response.status);
  const {value}=await response.json();
  if (!value) throw Error('No workload identity');
  return value;
}
async function write(form) {
  const jwt=await identity();
  const r=await fetch(endpoint,{...timeout(40000),method:'POST',headers:{Authorization:'Bearer '+jwt},body:form});
  if(!r.ok)throw Error('Publication HTTP '+r.status);
  const result=await r.json();
  if(result.run!==process.env.GITHUB_RUN_ID)throw Error('Unexpected receipt');
  return result;
}
async function posterMedia(image) {
  const url=new URL(image.url);
  if(url.protocol!=='https:'||!/^i\d+\.hdslb\.com$/.test(url.hostname)||!url.pathname.startsWith('/bfs/')||url.username||url.password||url.port) throw Error('Unknown image origin');
  const r=await fetch(url,{...timeout(22000),headers:{Referer:SPACE}});
  if(!r.ok||Number(r.headers.get('content-length'))>9*1024*1024)throw Error('Image HTTP '+r.status);
  const b=Buffer.from(await r.arrayBuffer());
  if (b.length<8192 || b.length>9*1024*1024) throw Error('Invalid image size');
  const png=b.subarray(0,8).toString('hex')==='89504e470d0a1a0a';
  const jpeg=b[0]===255&&b[1]===216&&b[2]===255;
  const webp=b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP';
  if (!png&&!jpeg&&!webp) throw Error('Unsupported weekly image');
  const width=png?b.readUInt32BE(16):Math.round(image.width);
  const height=png?b.readUInt32BE(20):Math.round(image.height);
  if (!(Math.max(width,height)>=500 && Math.min(width,height)>=180 && Math.max(width,height)<=12000))throw Error('Invalid weekly image dimensions');
  return {width,height,blob:new Blob([b],{type:png?'image/png':jpeg?'image/jpeg':'image/webp'})};
}

function makeData(previous,source) {
  const oldIDs=new Set(previous.known);
  const posts=source.posts.filter(p=>p.shot&&(!oldIDs.has(p.id)||(!previous.checked&&p.id===previous.latest.id)))
    .slice(0,8).map(({id,ts,text,video,duration})=>({id,ts,text,video,duration}));
  if(!oldIDs.has(source.latest)&&!posts.some(p=>p.id===source.latest)) throw Error('Incomplete newest post');
  if(source.latest!==previous.latest.id && source.posts[0].ts<previous.latest.ts)throw Error('Public feed is older than site');
  return {posts,latest:source.latest,revision:previous.revision};
}
async function prepare(previous,source) {
  const data=makeData(previous,source);
  const form=new FormData();
  for(const p of data.posts) {
    const item=source.posts.find(post=>post.id===p.id);
    form.set('shot-'+p.id,new Blob([item.shot],{type:'image/jpeg'}),'shot.jpg');
    if(item.cover)form.set('cover-'+p.id,new Blob([item.cover],{type:'image/jpeg'}),'cover.jpg');
  }
  const next=selectPoster(source.posts,previous.poster);
  const origin=source.posts.find(p=>p.id===next?.id);
  const picture=origin?.images?.[next?.imgIndex];
  if(picture && (next!==previous.poster || !previous.poster.file)) {
    try {
      const {blob,width,height}=await posterMedia(picture);
      const {id,start,end,imgIndex,ts,inferred}=next;
      data.poster={id,start,end,imgIndex,ts,inferred,width,height};
      form.set('poster',blob,'poster');
    } catch {
      console.warn('Weekly image unavailable, keeping previous poster. Will check again next run.');
    }
  }
  form.set('data',JSON.stringify(data));
  return {form,data};
}

async function synchronize() {
  const previous=await status();
  console.log('Site reachable. Known posts:',previous.known.length);
  let packet;
  try {
    const known=previous.known.filter(id=>previous.checked || id!==previous.latest.id);
    const source=await capture(known);
    console.log('Public posts verified:',source.posts.length,'Latest:',source.latest);
    packet=await prepare(previous,source);
  } catch (error) {
    const failure=new FormData();
    failure.set('data',JSON.stringify({failure:true}));
    const receipt=await write(failure);
    if(receipt.result==='source_unavailable')console.log('Last good snapshot retained. Publisher verified.');
    throw error;
  }
  const {form,data}=packet;
  const receipt=await write(form);
  const verify=await status();
  if(verify.result!=='ok'||verify.run!==receipt.run||verify.checked!==receipt.checked||
    verify.latest.id!==data.latest||data.posts.some(p=>!verify.known.includes(p.id))||
    (data.poster&&verify.poster.id!==data.poster.id))throw Error('Could not confirm update');
  console.log('Sync: checked',verify.asOf,'Asia/Shanghai. Captures:',data.posts.length,
    'Weekly picture:',verify.poster.id,'Revision:',verify.revision);
}
if (process.env.GITHUB_ACTIONS==='true') {
  try { await synchronize(); }
  catch(e) {
    // Never print HTTP headers, tokens, private URLs, HTML or full post contents.
    console.error('Sync:',String(e.message).split('\n')[0].replace(/https?:\/\/\S+/g,'[site]').slice(0,180));
    process.exitCode=1;
  }
}
