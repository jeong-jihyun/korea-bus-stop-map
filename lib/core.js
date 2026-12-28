// 검색 로직 (로컬 server.js 와 Vercel api/search.js 가 함께 사용)
const seoulApi = require('./seoul');
const BASE = 'https://apis.data.go.kr/1613000';

// ---------- 공공데이터 API 호출 ----------
// ---- 근본 대책: 공공 서버를 덜 부르고, 부르더라도 조심해서 부른다 ----
// 대전 등 지방 버스정보 서버는 접속(세션)을 30개만 받는데, 사용자 요청 하나가 호출 10여 개로 퍼지면 금방 막힌다(오류 99).
// 1) 같은 요청은 메모리에 담아 두고 다시 쓴다 (정류장·노선처럼 잘 안 변하는 것은 12시간, 버스 위치는 15초)
// 2) 같은 요청이 동시에 오면 하나만 부르고 결과를 나눠 쓴다
// 3) 이 서버에서 공공 서버로 나가는 호출은 동시에 3개까지만 한다
// 4) 그래도 막히면 잠깐 쉬었다 다시 부른다
const _cache = new Map(), _inflight = new Map();
let _active = 0; const _wait = [];
async function _slot() { if (_active >= 3) await new Promise((ok) => _wait.push(ok)); _active++; }
function _free() { _active--; const n = _wait.shift(); if (n) n(); }
const LIVE_OPS = new Set(['getRouteAcctoBusLcList', 'getSttnAcctoArvlPrearngeInfoList']);
async function tago(service, op, params, meta) {
  let pr = params;
  if (op === 'getCrdntPrxmtSttnList') pr = { ...params, gpsLati: (+params.gpsLati).toFixed(3), gpsLong: (+params.gpsLong).toFixed(3) }; // 약 100m 단위로 맞춰 같은 곳은 같은 요청으로
  const key = service + '|' + op + '|' + JSON.stringify(pr);
  const hit = _cache.get(key);
  if (hit && hit.exp > Date.now()) { if (meta) Object.assign(meta, hit.meta); return hit.v; }
  if (_inflight.has(key)) { const r = await _inflight.get(key); if (meta) Object.assign(meta, r.meta); return r.v; }
  const job = (async () => {
    const m = {};
    for (let t = 0; ; t++) {
      await _slot();
      try { const v = await tagoOnce(service, op, pr, m); return { v, meta: m }; }
      catch (e) {
        if (t < 3 && /오류 99|세션/.test(e.message)) { await new Promise((ok) => setTimeout(ok, 600 * (t + 1))); continue; }
        if (/오류 99|세션/.test(e.message)) e.message = '버스 정보 서버에 지금 접속자가 많아 응답하지 못해요. 잠시 뒤 다시 시도해 주세요.';
        throw e;
      } finally { _free(); }
    }
  })();
  _inflight.set(key, job);
  try {
    const r = await job;
    _cache.set(key, { v: r.v, meta: r.meta, exp: Date.now() + (LIVE_OPS.has(op) ? 10000 : 12 * 3600 * 1000) });
    if (_cache.size > 800) _cache.delete(_cache.keys().next().value);
    if (meta) Object.assign(meta, r.meta);
    return r.v;
  } finally { _inflight.delete(key); }
}
async function tagoOnce(service, op, params, meta) {
  const KEY = process.env.TAGO_API_KEY || '';
  const key = KEY.includes('%') ? KEY : encodeURIComponent(KEY); // Encoding/Decoding 키 둘 다 허용
  const qs = Object.entries({ ...params, _type: 'json' })
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join('&');
  const res = await fetch(`${BASE}/${service}/${op}?serviceKey=${key}&${qs}`);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); }
  catch (e) { throw new Error('공공데이터 API 응답을 읽지 못했어요. 인증키와 활용신청 상태를 확인하세요. (' + text.slice(0, 100) + ')'); }
  const authErr = json.OpenAPI_ServiceResponse && json.OpenAPI_ServiceResponse.cmmMsgHeader;
  if (authErr) { // 서비스 활용신청이 안 됐거나 키 문제일 때 오는 모양 (예전에는 빈 결과로 오해했음)
    throw new Error(`공공데이터 인증 오류(${authErr.returnReasonCode}): ${authErr.returnAuthMsg || authErr.errMsg}. 공공데이터포털에서 "${service}" 서비스의 활용신청이 되어 있는지 확인하세요.`);
  }
  const header = json.response && json.response.header;
  if (header && header.resultCode && header.resultCode !== '00') {
    throw new Error(`API 오류 ${header.resultCode}: ${header.resultMsg}`);
  }
  const items = json.response && json.response.body && json.response.body.items;
  if (meta) { meta.totalCount = json.response && json.response.body ? json.response.body.totalCount : undefined; meta.resultMsg = header ? header.resultMsg : ''; }
  if (!items || items === '') return [];
  const item = items.item;
  return item == null ? [] : Array.isArray(item) ? item : [item];
}

// 두 좌표 사이 거리(m)
function dist(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = (d) => (d * Math.PI) / 180;
  const a = Math.sin(rad(lat2 - lat1) / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(rad(lng2 - lng1) / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// ---------- 실제 검색 ----------
// 1) 내 위치 근처 정류장 -> 어느 도시(cityCode)인지 알아냄
// 2) 그 도시에서 버스 번호로 노선 찾기
// 3) 노선이 지나는 정류장 중 내 위치 반경 안에 있는 것만 고르기
async function search(bus, lat, lng, radius) {
  if (seoulApi.inSeoul(lat, lng)) return seoulApi.search(bus, lat, lng, radius, dist); // 서울은 서울시 API
  const near = await tago('BusSttnInfoInqireService', 'getCrdntPrxmtSttnList',
    { gpsLati: lat, gpsLong: lng, numOfRows: 30, pageNo: 1 });
  const cities = [...new Set(near.map((s) => s.citycode).filter(Boolean))];
  if (!cities.length) return { error: '이 위치 근처에서 정류장 정보를 찾지 못했어요. 서울 등 일부 지역은 이 공공 데이터에 없을 수 있어요. 지도에서 다른 지역(예: 대전)을 눌러 보세요.' };

  for (const cityCode of cities) {
    const found = await tago('BusRouteInfoInqireService', 'getRouteNoList',
      { cityCode, routeNo: bus, numOfRows: 50, pageNo: 1 });
    const routes = found.filter((r) => String(r.routeno) === bus).slice(0, 6);
    if (!routes.length) continue;

    const stops = new Map();
    for (const r of routes) {
      const list = await tago('BusRouteInfoInqireService', 'getRouteAcctoThrghSttnList',
        { cityCode, routeId: r.routeid, numOfRows: 300, pageNo: 1 });
      for (const s of list) {
        const d = dist(lat, lng, +s.gpslati, +s.gpslong);
        if (d > radius) continue;
        const e = stops.get(s.nodeid) ||
          { nodeId: s.nodeid, name: s.nodenm, no: s.nodeno, lat: +s.gpslati, lng: +s.gpslong, distance: Math.round(d), routeIds: [] };
        e.routeIds.push(r.routeid);
        stops.set(s.nodeid, e);
      }
    }
    return {
      cityCode,
      routes: routes.map((r) => ({ routeId: r.routeid, routeNo: r.routeno, type: r.routetp, from: r.startnodenm, to: r.endnodenm })),
      stops: [...stops.values()].sort((a, b) => a.distance - b.distance),
    };
  }
  return { error: `이 근처 지역에서 "${bus}"번 버스를 찾지 못했어요.` };
}

// ---------- 데모 모드 (인증키 없을 때 가짜 데이터) ----------
function demo(bus, lat, lng, radius) {
  const names = ['시청앞', '서울광장', '덕수궁', '대한문', '프레스센터', '남대문시장', '서울역버스환승센터', '숭례문', '을지로입구', '명동입구'];
  const stops = names.map((name, i) => {
    const ang = (i / names.length) * Math.PI * 2;
    const r = Math.min(radius, 1200) * (0.25 + 0.7 * ((i * 37) % 10) / 10);
    return {
      nodeId: 'DEMO' + i, name, no: String(1000 + i),
      lat: lat + (r * Math.cos(ang)) / 111000,
      lng: lng + (r * Math.sin(ang)) / (111000 * Math.cos((lat * Math.PI) / 180)),
      distance: Math.round(r), routeIds: ['DEMO'],
    };
  }).sort((a, b) => a.distance - b.distance);
  return {
    demo: true, cityCode: 'DEMO',
    routes: [{ routeId: 'DEMO', routeNo: bus, type: '샘플', from: '샘플 기점', to: '샘플 종점' }],
    stops,
  };
}


// ---------- 내 주변 정류장 + 거기 서는 버스 번호 ----------
// 1) 좌표 근처 정류장 조회  2) 정류장마다 경유 노선(버스 번호) 조회
async function nearby(lat, lng, radius) {
  if (seoulApi.inSeoul(lat, lng)) { // 서울은 서울시 API
    const r = await seoulApi.nearby(lat, lng, radius, dist);
    if (!r.stops.length) return { error: '이 위치 근처에서 서울 정류장을 찾지 못했어요. 반경을 넓혀 보세요.' };
    return r;
  }
  const list = await tago('BusSttnInfoInqireService', 'getCrdntPrxmtSttnList',
    { gpsLati: lat, gpsLong: lng, numOfRows: 30, pageNo: 1 });
  const stops = list.map((s) => ({
    nodeId: s.nodeid, name: s.nodenm, no: s.nodeno, cityCode: s.citycode,
    lat: +s.gpslati, lng: +s.gpslong,
    distance: Math.round(dist(lat, lng, +s.gpslati, +s.gpslong)),
  })).filter((s) => s.distance <= radius).sort((a, b) => a.distance - b.distance).slice(0, 10);
  if (!stops.length) {
    return { error: '이 위치 근처에서 정류장 정보를 찾지 못했어요. 서울 등 일부 지역은 이 공공 데이터에 없을 수 있어요. 지도에서 다른 지역(예: 대전)을 눌러 보세요.' };
  }
  let failed = 0, lastErr = '';
  const queue = stops.slice();
  const worker = async () => { for (let s; (s = queue.shift());) await one(s); };
  const one = async (s) => {
    try {
      const rs = await tago('BusSttnInfoInqireService', 'getSttnThrghRouteList',
        { cityCode: s.cityCode, nodeid: s.nodeId, nodeId: s.nodeId, numOfRows: 50, pageNo: 1 });
      const seen = new Set();
      s.routes = rs.filter((r) => { const k = r.routeno + '|' + r.routetp; if (seen.has(k)) return false; seen.add(k); return true; })
        .map((r) => ({ routeId: r.routeid, routeNo: String(r.routeno), type: r.routetp, from: r.startnodenm, to: r.endnodenm }))
        .sort((a, b) => a.routeNo.localeCompare(b.routeNo, 'ko', { numeric: true }));
    } catch (e) { failed++; lastErr = e.message; s.routes = []; }
  };
  await Promise.all([worker(), worker(), worker()]); // 한꺼번에 10개를 부르면 서버 세션 한도에 걸려서 3개씩만
  return { stops, routesError: failed === stops.length ? lastErr : null };
}

function demoNearby(lat, lng, radius) {
  const base = demo('', lat, lng, radius).stops.slice(0, 6);
  const sets = [['102', '5', '급행1'], ['102', '911'], ['5', '48', '602'], ['102'], ['911', '급행1'], ['48']];
  return { demo: true, stops: base.map((s, i) => ({ ...s, cityCode: 'DEMO', routes: sets[i % sets.length].map((n) => ({ routeNo: n, type: '샘플', from: '', to: '' })) })), routesError: null };
}

async function handleNearby(query) {
  const lat = parseFloat(query.lat);
  const lng = parseFloat(query.lng);
  const radius = Math.min(parseInt(query.radius || '500', 10) || 500, 3000);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return [400, { error: '위치가 필요해요.' }];
  try {
    const hasKey = !!process.env.TAGO_API_KEY;
    return [200, hasKey ? await nearby(lat, lng, radius) : demoNearby(lat, lng, radius)];
  } catch (e) { return [502, { error: e.message }]; }
}

// ---------- 지역 선택 / 전국 검색 ----------
// 도시 코드 목록 (전국 어느 도시가 데이터에 있는지)
async function cities() {
  const items = await tago('BusRouteInfoInqireService', 'getCtyCodeList', {});
  const list = items.map((x) => ({ code: String(x.citycode), name: x.cityname }));
  list.push({ code: 'seoul', name: '서울특별시' }); // TAGO 에 없어서 서울시 API 로 따로 처리
  return list.sort((a, b) => a.name.localeCompare(b.name, 'ko'));
}

// 동시에 n개씩만 호출 (공공데이터 서버에 한꺼번에 몰리지 않게)
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0, failed = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      try { out[k] = await fn(items[k]); } catch (e) { failed++; out[k] = null; }
    }
  }));
  return { out, failed };
}

// 버스 번호로 노선 찾기: city 가 'all' 이면 전국 모든 도시, 아니면 그 도시만
async function routesByNumber(bus, city, cityName) {
  const list = city === 'all' ? await cities() : [{ code: String(city), name: cityName || '' }];
  const { out, failed } = await pool(list, 8, async (c) => {
    if (c.code === 'seoul') return seoulApi.routesByNumber(bus);
    const found = await tago('BusRouteInfoInqireService', 'getRouteNoList',
      { cityCode: c.code, routeNo: bus, numOfRows: 50, pageNo: 1 });
    return found.filter((r) => String(r.routeno) === bus).map((r) => ({
      cityCode: c.code, cityName: c.name, routeId: r.routeid, routeNo: String(r.routeno),
      type: r.routetp, from: r.startnodenm, to: r.endnodenm,
    }));
  });
  const routes = out.filter(Boolean).flat();
  return { routes, searched: list.length, failed };
}

// 노선 하나가 지나는 모든 정류장 (순서대로)
async function routeStops(city, routeId) {
  if (city === 'seoul') return seoulApi.routeStops(routeId);
  const list = await tago('BusRouteInfoInqireService', 'getRouteAcctoThrghSttnList',
    { cityCode: city, routeId, numOfRows: 300, pageNo: 1 });
  const stops = list.map((s) => ({
    nodeId: s.nodeid, name: s.nodenm, no: s.nodeno, lat: +s.gpslati, lng: +s.gpslong, order: +s.nodeord || 0,
    dir: +s.updowncd === 1 ? 1 : 0, // 0 상행(정방향), 1 하행(반대 방향)
  })).filter((s) => !Number.isNaN(s.lat) && !Number.isNaN(s.lng))
    .sort((a, b) => a.order - b.order);
  // TAGO 는 지역에 따라 상하행 값이 모두 같게 오기도 함 → 갔다가 되돌아오는 노선으로 보고 중간에서 나눔 (추정)
  let dirGuess = false;
  if (stops.length >= 6 && stops.every((s) => s.dir === 0)) {
    const half = Math.ceil(stops.length / 2);
    stops.forEach((s, i) => { if (i >= half) s.dir = 1; });
    dirGuess = true;
  }
  return { stops, dirGuess };
}

// 노선을 달리는 버스의 현재 위치 (실시간)
async function buses(city, routeId) {
  if (city === 'seoul') return { buses: await seoulApi.buses(routeId) };
  const meta = {};
  const list = await tago('BusLcInfoInqireService', 'getRouteAcctoBusLcList',
    { cityCode: city, routeId, numOfRows: 100, pageNo: 1 }, meta);
  return {
    source: { totalCount: meta.totalCount, resultMsg: meta.resultMsg }, // 공공데이터가 알려준 총 건수 (0이면 지금 위치 정보가 없다는 뜻)
    buses: list.map((b) => ({
      id: b.vehicleno, plate: b.vehicleno, lat: +b.gpslati, lng: +b.gpslong,
      nodeId: b.nodeid, nodeName: b.nodenm, order: +b.nodeord || 0,
    })).filter((b) => !Number.isNaN(b.lat) && !Number.isNaN(b.lng)),
  };
}


// ---------- 내 주변을 달리는 버스 한눈에 ----------
// 주변 정류장에 서는 노선들의 실시간 버스 위치를 모아서 한 번에 돌려준다.
// 공공데이터 호출 횟수(하루 제한)를 아끼려고 가장 가까운 정류장의 노선부터 최대 MAX_ROUTES개만 본다.
const MAX_ROUTES = 8;
async function nearBuses(lat, lng, radius) {
  const near = await nearby(lat, lng, radius);
  if (near.error) return near;
  const routes = new Map();
  for (const s of near.stops) {
    for (const r of s.routes || []) {
      if (!r.routeId) continue;
      const k = s.cityCode + '|' + r.routeId;
      if (!routes.has(k)) routes.set(k, { city: s.cityCode, routeId: r.routeId, routeNo: r.routeNo, type: r.type, from: r.from, to: r.to, stop: s.name, stopDist: s.distance });
    }
  }
  const all = [...routes.values()];
  const picked = all.slice(0, MAX_ROUTES);
  let failed = 0, lastErr = '';
  // 지방 버스정보 서버는 동시 접속(세션) 수가 적어서(예: 30/30) 한꺼번에 부르면 "가용한 세션이 없다(99)"로 막힌다.
  // 그래서 2개씩만 부르고, 그 오류면 잠깐 쉬었다 다시 부른다.
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  async function oneRoute(r) {
    for (let t = 0; t < 3; t++) {
      try { return { r, list: (await buses(r.city, r.routeId)).buses || [] }; }
      catch (e) {
        lastErr = e.message;
        if (t < 2 && /오류 99|세션/.test(e.message)) { await sleep(700 * (t + 1)); continue; }
        failed++; return { r, list: [] };
      }
    }
    failed++; return { r, list: [] };
  }
  const lists = [];
  for (let i = 0; i < picked.length; i += 2) lists.push(...await Promise.all(picked.slice(i, i + 2).map(oneRoute)));
  if (failed === picked.length && picked.length && /오류 99|세션/.test(lastErr)) lastErr = '버스 정보 서버에 지금 접속자가 많아 응답하지 못해요. 잠시 뒤 "새로고침"을 눌러 주세요.';
  const maxD = Math.max(radius * 3, 1500);
  const out = [];
  for (const { r, list } of lists) {
    for (const b of list) {
      if (b.lat == null || b.lng == null) continue;
      const d = Math.round(dist(lat, lng, b.lat, b.lng));
      if (d > maxD) continue;
      out.push({ id: b.id || b.plate, plate: b.plate, routeNo: r.routeNo, type: r.type, to: r.to, lat: b.lat, lng: b.lng, nodeName: b.nodeName || '', atStop: !!b.atStop, distance: d });
    }
  }
  out.sort((a, b) => a.distance - b.distance);
  return {
    buses: out, routesTotal: all.length, routesChecked: picked.length, failed,
    error: failed === picked.length && picked.length ? lastErr : null,
    stops: near.stops.map((s) => ({ name: s.name, lat: s.lat, lng: s.lng })),
  };
}

function demoNearBuses(lat, lng) {
  const names = ['102', '5', '911', '48'];
  return { demo: true, routesTotal: 4, routesChecked: 4, failed: 0, stops: [], buses: names.flatMap((n, i) => [0, 1].map((k) => {
    const a = (i * 1.7 + k * 3.1), d = 0.002 + 0.0012 * (i + k);
    return { id: n + k, plate: '샘플' + n + k, routeNo: n, type: '샘플', to: '샘플 종점', lat: lat + Math.sin(a) * d, lng: lng + Math.cos(a) * d, nodeName: '샘플 정류장', atStop: false, distance: Math.round(d * 111000) };
  })) };
}

async function handleNearBuses(query) {
  const lat = parseFloat(query.lat);
  const lng = parseFloat(query.lng);
  const radius = Math.min(parseInt(query.radius || '500', 10) || 500, 1500);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return [400, { error: '위치가 필요해요.' }];
  try {
    return [200, process.env.TAGO_API_KEY ? await nearBuses(lat, lng, radius) : demoNearBuses(lat, lng)];
  } catch (e) { return [502, { error: e.message }]; }
}

// ---------- 주소 -> 좌표 ----------
// 카카오 로컬 API(무료, REST API 키 필요)가 있으면 그걸 먼저 쓰고, 없으면 OpenStreetMap Nominatim(무료, 키 없음)으로 찾는다.
async function kakaoGeocode(q, key) {
  const get = async (path) => {
    const r = await fetch('https://dapi.kakao.com/v2/local/search/' + path + '?size=6&query=' + encodeURIComponent(q), { headers: { Authorization: 'KakaoAK ' + key } });
    if (!r.ok) throw new Error('카카오 주소 검색 오류 (' + r.status + ')' + (r.status === 401 || r.status === 403 ? ' — 키 또는 카카오맵 사용 설정을 확인해 주세요.' : ''));
    return (await r.json()).documents || [];
  };
  const [addr, place] = await Promise.all([get('address.json'), get('keyword.json').catch(() => [])]);
  const out = [];
  for (const d of addr) {
    const road = d.road_address, jibun = d.address;
    const main = (road && road.address_name) || d.address_name;
    const bld = road && road.building_name;
    out.push({ name: main + (bld ? ' (' + bld + ')' : ''), sub: (jibun && jibun.address_name && jibun.address_name !== main) ? '지번 ' + jibun.address_name : '', label: bld || main, lat: +d.y, lng: +d.x });
  }
  for (const d of place) {
    out.push({ name: d.place_name, sub: d.road_address_name || d.address_name || '', label: d.place_name, lat: +d.y, lng: +d.x });
  }
  return out;
}

async function nominatimGeocode(q) {
  const tryQ = async (text) => {
    const u = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&countrycodes=kr&accept-language=ko&q=' + encodeURIComponent(text);
    const r = await fetch(u, { headers: { 'User-Agent': 'korea-bus-stop-map/1.0 (https://github.com/jeong-jihyun/korea-bus-stop-map)' } });
    if (!r.ok) throw new Error('주소 검색 서버가 응답하지 않아요. (' + r.status + ')');
    return r.json();
  };
  let list = await tryQ(q);
  if (!list.length) { // 동·호수 같은 뒤쪽 상세를 덜어 내고 한 번 더
    const short = q.replace(/\s*(\d+\s*(동|호|층)|[A-Za-z]동|지하\s*\d*층?)\s*$/g, '').trim();
    if (short && short !== q) list = await tryQ(short);
  }
  return list.map((x) => {
    const name = x.display_name.replace(/, 대한민국$/, '').replace(/, \d{5}$/, '');
    return { name, sub: '', label: name.split(',').slice(0, 2).map((t) => t.trim()).join(' '), lat: +x.lat, lng: +x.lon };
  });
}

async function geocode(q) {
  const key = process.env.KAKAO_REST_API_KEY;
  const raw = (key ? await kakaoGeocode(q, key) : await nominatimGeocode(q)).filter((x) => !Number.isNaN(x.lat) && !Number.isNaN(x.lng));
  const seen = new Set(); // 이름이 같고 위치도 거의 같은 후보는 하나로
  return raw.filter((x) => { const k = x.name + '|' + x.lat.toFixed(3) + '|' + x.lng.toFixed(3); if (seen.has(k)) return false; seen.add(k); return true; })
    .filter((x, i, a) => !key ? a.findIndex((y) => y.name === x.name) === i : true).slice(0, 8);
}

async function handleGeocode(query) {
  const q = String(query.q || '').trim();
  if (q.length < 2) return [400, { error: '주소를 두 글자 이상 입력해 주세요.' }];
  try { return [200, { results: await geocode(q.slice(0, 120)), source: process.env.KAKAO_REST_API_KEY ? 'kakao' : 'osm' }]; } catch (e) { return [502, { error: e.message }]; }
}

function demoCities() { return [{ code: '25', name: '대전광역시(샘플)' }, { code: '21', name: '부산광역시(샘플)' }]; }
function demoRoutes(bus) {
  return { demo: true, searched: 2, failed: 0, routes: [
    { cityCode: '25', cityName: '대전광역시(샘플)', routeId: 'DEMO1', routeNo: bus, type: '샘플', from: '샘플 기점', to: '샘플 종점' },
    { cityCode: '21', cityName: '부산광역시(샘플)', routeId: 'DEMO2', routeNo: bus, type: '샘플', from: '샘플 기점', to: '샘플 종점' }] };
}
function demoRouteStops() {
  const names = ['기점', '시청앞', '역앞', '대학교', '공원', '종점'];
  return { demo: true, stops: names.map((n, i) => ({ nodeId: 'D' + i, name: '샘플 ' + n, no: String(1000 + i), lat: 36.3504 + i * 0.004, lng: 127.3845 + i * 0.003, order: i + 1, dir: i < 3 ? 0 : 1 })) };
}
function demoBuses() {
  const s = demoRouteStops().stops;
  return { demo: true, buses: [1, 4].map((i) => ({ id: 'D' + i, plate: '샘플' + i, lat: s[i].lat, lng: s[i].lng, order: s[i].order, nodeId: s[i].nodeId, nodeName: s[i].name })) };
}

async function handleBuses(query) {
  const city = String(query.city || '').trim();
  const routeId = String(query.routeId || '').trim();
  if (!city || !routeId) return [400, { error: '지역과 노선이 필요해요.' }];
  try {
    return [200, process.env.TAGO_API_KEY ? await buses(city, routeId) : demoBuses()];
  } catch (e) { return [502, { error: e.message }]; }
}

async function handleCities() {
  try { return [200, { cities: process.env.TAGO_API_KEY ? await cities() : demoCities() }]; }
  catch (e) { return [502, { error: e.message }]; }
}

async function handleRoutes(query) {
  const bus = String(query.bus || '').trim();
  const city = String(query.city || '').trim();
  if (!bus || !city) return [400, { error: '버스 번호와 지역이 필요해요.' }];
  try {
    if (!process.env.TAGO_API_KEY) return [200, demoRoutes(bus)];
    const r = await routesByNumber(bus, city, String(query.cityName || ''));
    return [200, r];
  } catch (e) { return [502, { error: e.message }]; }
}

async function handleRouteStops(query) {
  const city = String(query.city || '').trim();
  const routeId = String(query.routeId || '').trim();
  if (!city || !routeId) return [400, { error: '지역과 노선이 필요해요.' }];
  try {
    return [200, process.env.TAGO_API_KEY ? await routeStops(city, routeId) : demoRouteStops()];
  } catch (e) { return [502, { error: e.message }]; }
}


// ---------- 정류장 번호로 도착정보 (정류장 안내판 모양) ----------
// 정류장 번호 → 정류장 찾기 → 그 정류장의 도착예정 + 경유 노선을 합쳐 한 표로
async function arrivals(query) {
  const no = String(query.no || '').trim();
  let city = String(query.city || '').trim();
  const lat = parseFloat(query.lat), lng = parseFloat(query.lng);
  if (!no) return { error: '정류장 번호를 입력해 주세요.' };
  if (city === 'seoul' || (!city && seoulApi.inSeoul(lat, lng))) return seoulApi.arrivals(no);
  if (!city) { // 지역을 안 골랐으면 내 위치에서 가장 가까운 정류장의 지역으로
    if (Number.isNaN(lat) || Number.isNaN(lng)) return { error: '지역을 골라 주세요.' };
    const near = await tago('BusSttnInfoInqireService', 'getCrdntPrxmtSttnList', { gpsLati: lat, gpsLong: lng, numOfRows: 5, pageNo: 1 });
    city = near[0] && String(near[0].citycode);
    if (!city) return { error: '이 위치 근처에서 정류장 지역을 찾지 못했어요. 지역을 직접 골라 주세요.' };
  }
  const found = await tago('BusSttnInfoInqireService', 'getSttnNoList', { cityCode: city, nodeNo: no, numOfRows: 20, pageNo: 1 });
  const stops = found.filter((x) => String(x.nodeno) === no);
  if (!stops.length) return { error: `정류장 번호 ${no} 을(를) 이 지역에서 찾지 못했어요. 번호와 지역을 확인해 주세요.` };
  const st = stops[0];
  const [arr, thr] = await Promise.all([
    tago('ArvlInfoInqireService', 'getSttnAcctoArvlPrearngeInfoList', { cityCode: city, nodeId: st.nodeid, numOfRows: 50, pageNo: 1 }),
    tago('BusSttnInfoInqireService', 'getSttnThrghRouteList', { cityCode: city, nodeId: st.nodeid, numOfRows: 50, pageNo: 1 }).catch(() => []),
  ]);
  const routes = new Map(); // routeId -> 행
  thr.forEach((r) => routes.set(String(r.routeid), { routeId: String(r.routeid), routeNo: String(r.routeno), type: r.routetp || '', cityCode: city, status: 'none' }));
  arr.sort((a, b) => (+a.arrtime || 0) - (+b.arrtime || 0)).forEach((a) => {
    const id = String(a.routeid);
    const row = routes.get(id) || { routeId: id, routeNo: String(a.routeno), type: a.routetp || '', cityCode: city };
    const sec = +a.arrtime || 0, left = +a.arrprevstationcnt;
    const one = { min: Math.max(0, Math.round(sec / 60)), sec, stopsLeft: Number.isNaN(left) ? null : left };
    if (row.status !== 'ok') { Object.assign(row, one, { status: 'ok' }); } else if (row.next == null) { row.next = one.min; }
    routes.set(id, row);
  });
  const rows = [...routes.values()];
  // 종착지·버스 위치(몇 정류장 전)는 노선 정류장 목록에서 (12시간 캐시라 처음 한 번만 느림)
  await pool(rows, 3, async (r) => {
    try {
      const rs = await routeStops(city, r.routeId);
      const list = rs.stops;
      const i = list.findIndex((x) => x.nodeId === st.nodeid);
      if (i < 0) return;
      const dir = list[i].dir;
      const same = list.filter((x) => x.dir === dir);
      const lastDir0 = list.filter((x) => x.dir === 0);
      r.dest = dir ? list[list.length - 1].name : (lastDir0[lastDir0.length - 1] || {}).name;
      if (r.stopsLeft != null) {
        const k = same.findIndex((x) => x.nodeId === st.nodeid);
        const at = same[Math.max(0, k - r.stopsLeft)];
        if (at) r.locName = at.name;
      }
    } catch (e) { /* 종착지를 못 구해도 표는 보여 줌 */ }
  });
  rows.sort((a, b) => (a.status === 'ok' ? 0 : 1) - (b.status === 'ok' ? 0 : 1) || (a.sec || 0) - (b.sec || 0) || a.routeNo.localeCompare(b.routeNo, 'ko', { numeric: true }));
  return { city, stop: { nodeId: st.nodeid, name: st.nodenm, no }, at: Date.now(), rows };
}
async function handleArrivals(query) {
  try { return [200, process.env.TAGO_API_KEY ? await arrivals(query) : { error: '데모 모드에서는 도착정보를 쓸 수 없어요. (인증키가 필요해요)' }]; }
  catch (e) { return [502, { error: e.message }]; }
}

// 요청 값 검사 + 실제/데모 선택
async function handle(query) {
  const bus = String(query.bus || '').trim();
  const lat = parseFloat(query.lat);
  const lng = parseFloat(query.lng);
  const radius = Math.min(parseInt(query.radius || '1000', 10) || 1000, 5000);
  if (!bus || Number.isNaN(lat) || Number.isNaN(lng)) return [400, { error: '버스 번호와 위치가 필요해요.' }];
  try {
    const hasKey = !!process.env.TAGO_API_KEY;
    return [200, hasKey ? await search(bus, lat, lng, radius) : demo(bus, lat, lng, radius)];
  } catch (e) { return [502, { error: e.message }]; }
}

module.exports = { handle, handleNearby, handleCities, handleRoutes, handleRouteStops, handleBuses, handleNearBuses, handleGeocode, handleArrivals };
