import { insideArea, isFresh, locationTime, SHARE_TTL } from './geo.mjs';
import { avatarInputType, MAX_AVATAR_INPUT_BYTES, prepareAvatar } from './avatar.mjs';
import { locationBlock, locationPermission, locationErrorMessage, locationServiceError } from './location-diagnostics.mjs';

const $ = (id) => document.getElementById(id);
let api;
let startupError;
try {
  if (typeof globalThis.supabase?.createClient !== 'function') {
    startupError = 'Supabase のライブラリを読み込めませんでした。通信やコンテンツブロッカーを確認して再読み込みしてください。';
  } else {
    api = globalThis.supabase.createClient('https://lmzhrdahgvhkbgvkjbjj.supabase.co', 'sb_publishable_cXlRIrQLjJa1W-LjLsTsnQ_zmL0TT7c');
  }
} catch {
  startupError = 'Supabase を初期化できませんでした。ブラウザで開き直し、再読み込みしてください。';
}
const L = globalThis.L;
const bucket = api?.storage.from('campus-avatars');
const profileFields = 'id,username,avatar_url';
const friendCodePattern = /^(?=.*[A-Z])(?=.*[0-9])[ACDEFHJKMNPQRTUVWXY3479]{5}$/;
const center = [35.6655, 139.6363];
let user, profile, channel, map, areaLayer, myLayer, friendLayer, selfFix, polygon;
let relations = [], people = new Map(), positions = new Map(), markers = new Map();
let revision = 0, refreshVersion = 0, activeRefresh, page = 'map', signup = false;
let profileLoadFailed = false;
let areaRequest, areaError;
let noticeTimer, refreshTimer, expiryTimer, searchResult;
let shareToken = null, stopPending = false, sharingBusy = false, watchId = null, gpsRun = 0, lastSent = 0, sending = false;
const images = new Map();

function show(message, persistent = false) {
  clearTimeout(noticeTimer);
  $('notice').textContent = message;
  $('notice').hidden = false;
  if (!persistent) noticeTimer = setTimeout(() => { $('notice').hidden = true; }, 6500);
}

async function value(operation) {
  const {data, error} = await operation;
  if (error) throw error;
  return data;
}

function messageFor(error) {
  const messages = {
    invalid_credentials: 'メールアドレスまたはパスワードが違います。',
    email_not_confirmed: '確認メールのリンクを開いてからログインしてください。',
    user_already_exists: 'このメールアドレスは登録済みです。',
    weak_password: 'パスワードを長くして再試行してください。',
    over_email_send_rate_limit: 'メール送信の制限に達しました。時間をおいて再試行してください。',
    23505: 'このフレンドとの関係または申請がすでにあります。',
    PGRST202: 'Supabase の追加設定が必要です。README を確認してください。'
  };
  return messages[error?.code] || '処理に失敗しました。通信状況を確認してもう一度お試しください。';
}

function bind(id, event, handler) {
  $(id).addEventListener(event, async (e) => {
    e.preventDefault();
    const button = e.submitter || (e.currentTarget.tagName === 'BUTTON' ? e.currentTarget : null);
    if (button) button.disabled = true;
    try { await handler(e); } catch (error) { show(messageFor(error)); }
    finally { if (button) button.disabled = false; }
  });
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, callback) {
  const node = element('button', text);
  node.type = 'button';
  node.addEventListener('click', async () => {
    node.disabled = true;
    try { await callback(); } catch (error) { show(messageFor(error)); }
    finally { node.disabled = false; }
  });
  return node;
}

function avatar(person) {
  const fallback = Array.from(person.username || '？')[0];
  const node = element('span', fallback, 'avatar');
  node.setAttribute('aria-hidden', 'true');
  if (!person.avatar_url) return node;
  const path = person.avatar_url;
  if (!images.has(path)) {
    images.set(path, value(bucket.download(path)).then((blob) => {
      if (!images.has(path)) return null;
      const url = URL.createObjectURL(blob);
      images.set(path, url);
      return url;
    }).catch(() => { images.delete(path); return null; }));
  }
  Promise.resolve(images.get(path)).then((url) => {
    if (!url || images.get(path) !== url) return;
    const img = element('img');
    img.alt = '';
    img.src = url;
    node.replaceChildren(img);
  });
  return node;
}

function pruneImages(allowed) {
  for (const [path, url] of images) {
    if (allowed.has(path)) continue;
    if (typeof url === 'string') URL.revokeObjectURL(url);
    images.delete(path);
  }
}

function setAuthMode(create) {
  signup = create;
  $('signup-name').hidden = !create;
  const {username, password} = $('auth-form').elements;
  username.required = create;
  password.autocomplete = create ? 'new-password' : 'current-password';
  $('auth-heading').textContent = create ? 'アカウントを作成' : 'Campus Now にログイン';
  $('auth-submit').textContent = create ? 'アカウントを作成' : 'ログイン';
  $('signup-mode').setAttribute('aria-pressed', create);
  $('login-mode').setAttribute('aria-pressed', !create);
}

function setView(view) {
  for (const id of ['auth','onboarding','app']) $(id).hidden = id !== view;
  $('nav').hidden = view !== 'app';
  $('open-menu').hidden = view !== 'app';
  if (view !== 'app') closeAccountMenu();
}

function closeAccountMenu() {
  if ($('account-menu').open) $('account-menu').close();
  $('open-menu').setAttribute('aria-expanded','false');
}

function selectPage(next) {
  closeAccountMenu();
  if (page !== next) window.scrollTo(0,0);
  page = next;
  for (const id of ['map','friends','profile']) $(id + '-page').hidden = id !== next;
  for (const tab of document.querySelectorAll('[data-page]')) {
    if (tab.dataset.page === next) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  if (next === 'map') requestAnimationFrame(() => map?.invalidateSize());
  if (next === 'friends') refreshSoon();
}

function initMap() {
  if (map) return;
  if (!L) throw new Error('Leaflet unavailable');
  map = L.map('map', {maxZoom:19}).setView(center, 15);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom:19, attribution:'&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  }).addTo(map);
  myLayer = L.layerGroup().addTo(map);
  friendLayer = L.layerGroup().addTo(map);
}

function displayArea(vertices) {
  areaLayer?.remove();
  areaLayer = L.polygon(vertices, {color:'#167bb0',weight:2,fillColor:'#28b3ee',fillOpacity:.13,dashArray:'6 5',interactive:false}).addTo(map);
  if (map.getSize().x > 0) map.fitBounds(areaLayer.getBounds(), {padding:[24,24],maxZoom:16});
}

function makeMarker(layer, person, location, own = false) {
  const coordinate = [location.latitude, location.longitude];
  L.circle(coordinate, {radius:location.accuracy ?? 0,color:own ? '#00649a' : '#446da0',weight:1,fillOpacity:.1,interactive:false}).addTo(layer);
  const popup = element('div');
  popup.append(element('strong', own ? '自分 · ' + person.username : person.username),
    element('div', '最終取得 ' + locationTime(location)),
    element('div', '測位精度 約 ' + Math.round(location.accuracy ?? 0) + ' m'));
  const icon = L.divIcon({html:avatar(person),className:own ? 'map-avatar mine' : 'map-avatar',iconSize:[44,44],iconAnchor:[22,22]});
  return L.marker(coordinate, {icon, title:person.username, alt:person.username}).bindPopup(popup).addTo(layer);
}

function renderOwn() {
  myLayer?.clearLayers();
  if (selfFix && profile && myLayer) makeMarker(myLayer, profile, selfFix, true);
}

function jumpTo(position, marker) {
  selectPage('map');
  requestAnimationFrame(() => {
    map.invalidateSize();
    map.setView([position.latitude,position.longitude], Math.max(17,map.getZoom()));
    marker?.openPopup();
  });
}

function friendRow(person, note, actions) {
  const row = element('div', null, 'row');
  const details = element('div', null, 'row-text');
  details.append(element('strong', person.username));
  if (note) details.append(element('small', note));
  row.append(avatar(person), details, ...actions);
  return row;
}

function renderFriends() {
  const previousTab = document.activeElement;
  const focusKey = previousTab?.dataset.friendAction;
  const popup = [...markers].find(([,marker]) => marker.isPopupOpen())?.[0];
  const lists = {accepted:[], incoming:[], outgoing:[]};
  friendLayer?.clearLayers();
  markers.clear();
  let visible = 0;

  for (const relation of relations) {
    const incoming = relation.receiver_id === user?.id;
    const id = incoming ? relation.requester_id : relation.receiver_id;
    const person = people.get(id);
    if (!person) continue;
    const location = positions.get(id);
    let actions, note, list;
    if (relation.status === 'accepted') {
      list = 'accepted';
      actions = [];
      note = '非公開';
      if (isFresh(location)) {
        note = '最終取得 ' + locationTime(location);
        const marker = makeMarker(friendLayer, person, location);
        markers.set(id, marker);
        if (popup === id && page === 'map') marker.openPopup();
        actions.push(button('地図で見る', () => {
          const fresh = positions.get(id);
          if (isFresh(fresh)) jumpTo(fresh, markers.get(id));
        }));
        visible++;
      }
      actions.push(button('解除', async () => {
        if (confirm(person.username + 'さんとのフレンド登録を解除しますか？')) await changeRelation(relation.id);
      }));
    } else {
      list = incoming ? 'incoming' : 'outgoing';
      actions = incoming ? [button('承認', () => changeRelation(relation.id, true)),button('拒否', () => changeRelation(relation.id))]
        : [button('取り消し', () => changeRelation(relation.id))];
    }
    actions.forEach((action, index) => { action.dataset.friendAction = relation.id + '-' + index; });
    lists[list].push(friendRow(person, note, actions));
  }

  for (const [key, id, empty] of [['accepted','friend-list','フレンドはまだいません。'],['incoming','incoming','受信した申請はありません。'],['outgoing','outgoing','送信した申請はありません。']]) {
    $(id).replaceChildren(...(lists[key].length ? lists[key] : [element('p',empty,'muted')]));
  }
  if (focusKey) [...$('friends-page').querySelectorAll('[data-friend-action]')].find((node) => node.dataset.friendAction === focusKey)?.focus({preventScroll:true});
  $('friend-count').textContent = '(' + lists.accepted.length + ')';
  $('map-summary').textContent = '地図に表示中のフレンド ' + visible + '人';
  clearTimeout(expiryTimer);
  const next = Math.min(...[...positions.values()].filter((position) => isFresh(position)).map((position) => Date.parse(position.updated_at) + SHARE_TTL));
  if (Number.isFinite(next)) expiryTimer = setTimeout(renderFriends, Math.max(0,next - Date.now() + 5));
}

async function refreshFriends() {
  const viewer = user?.id;
  const version = ++refreshVersion;
  if (!viewer || !profile) return;
  const current = () => user?.id === viewer && refreshVersion === version;

  try {
    const all = await value(api.from('friendships').select('id,requester_id,receiver_id,status').order('created_at'));
    const ids = all.map((row) => row.requester_id === viewer ? row.receiver_id : row.requester_id);
    const accepted = all.filter((row) => row.status === 'accepted').map((row) => row.requester_id === viewer ? row.receiver_id : row.requester_id);
    const [profiles, fixes] = await Promise.all([
      ids.length ? value(api.from('profiles').select(profileFields).in('id', ids)) : [],
      accepted.length ? value(api.from('locations').select('user_id,latitude,longitude,accuracy,updated_at').in('user_id', accepted)) : []
    ]);
    if (!current()) return;
    relations = all;
    people = new Map(profiles.map((person) => [person.id,person]));
    positions = new Map(fixes.map((fix) => [fix.user_id,fix]));
    pruneImages(new Set([profile.avatar_url,...profiles.map((person) => person.avatar_url)]));
    renderFriends();
    renderSearch();
  } catch {
    if (!current()) return;
    positions.clear();
    renderFriends();
    $('map-summary').textContent = 'フレンドの位置を確認できません。再接続時に更新します。';
  }
}

function refreshSoon() {
  if (!profile) return;
  refreshVersion++;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (activeRefresh) { refreshSoon(); return; }
    activeRefresh = refreshFriends().finally(() => { activeRefresh = null; });
  }, 150);
}

async function changeRelation(id, accept = false) {
  const table = api.from('friendships');
  await value((accept ? table.update({status:'accepted'}) : table.delete()).eq('id',id).select('id').single());
  if (!accept) {
    relations = relations.filter((row) => row.id !== id);
    renderFriends();
  }
  refreshSoon();
  show(accept ? 'フレンド申請を承認しました。' : '更新しました。');
}

function renderSearch() {
  if (!searchResult) return;
  const existing = relations.some((row) => [row.requester_id,row.receiver_id].includes(searchResult.id));
  const result = searchResult;
  $('search-result').replaceChildren(friendRow(result, existing ? '登録済み、または申請中' : '', existing ? [] : [
    button('申請する', async () => {
      await value(api.from('friendships').insert({requester_id:user.id,receiver_id:result.id}));
      searchResult = null;
      $('search-result').textContent = '申請を送りました。';
      refreshSoon();
    })
  ]));
}

function sharingKey() { return 'campus-gps:' + user.id; }

function savePreference() {
  localStorage.setItem(sharingKey(), JSON.stringify({token:shareToken, stop:stopPending}));
}

function updateToggle() {
  for (const id of ['map-share','profile-share']) {
    $(id).disabled = sharingBusy;
    $(id).setAttribute('aria-pressed', Boolean(shareToken));
    $(id).textContent = stopPending ? '共有停止を再試行' : shareToken ? '共有 ON' : '共有 OFF';
  }
}

function stopWatch() {
  gpsRun++;
  if (watchId !== null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}

function showLocationProblem(message) {
  $('gps-status').textContent = message;
  show(message);
}

async function setSharing(enabled, reason) {
  if (!profile || sharingBusy) return;
  sharingBusy = true;
  const original = revision;
  if (!enabled) {
    shareToken = null;
    stopPending = true;
    stopWatch();
    savePreference();
  }
  updateToggle();

  try {
    if (enabled) {
      const blocked = locationBlock();
      if (blocked) { showLocationProblem(blocked); return; }
      if (typeof globalThis.crypto?.randomUUID !== 'function') {
        showLocationProblem('このブラウザでは安全な共有セッションを作成できません。Safari や Chrome の最新版で開いてください。');
        return;
      }
      if (await locationPermission() === 'denied') {
        if (original === revision) showLocationProblem(locationErrorMessage(1));
        return;
      }
      if (original !== revision) return;
      if (!polygon) {
        $('gps-status').textContent = '共有エリアを読み込んでいます…';
        await loadSharingArea();
        if (original !== revision) return;
        if (!polygon) { showLocationProblem(areaError); return; }
      }
    }
    const token = enabled ? crypto.randomUUID() : null;
    await value(api.rpc('campus_sharing', {session_id:token}));
    if (original !== revision) return;
    shareToken = token;
    stopPending = false;
    savePreference();
    lastSent = 0;
    $('gps-status').textContent = reason || (enabled ? '位置情報を取得しています…' : '位置情報の共有を停止しました。');
  } catch (error) {
    if (original !== revision) return;
    $('gps-status').textContent = enabled ? locationServiceError(error,'位置共有の開始') : '共有停止をサーバーに反映できていません。再接続時に再試行します。';
    show($('gps-status').textContent, !enabled);
  } finally {
    if (original === revision) {
      sharingBusy = false;
      updateToggle();
      if (enabled && shareToken) startWatch();
    }
  }
}

async function processFix(fix, run, force = false) {
  if (run !== gpsRun || !profile) return;
  const {latitude,longitude,accuracy} = fix.coords;
  const position = {latitude,longitude,accuracy,updated_at:new Date(fix.timestamp).toISOString()};
  selfFix = position;
  renderOwn();
  if (!shareToken) {
    $('gps-status').textContent = stopPending ? '共有停止をサーバーに反映できていません。' : '自分の最終取得 ' + locationTime(position) + ' · 共有 OFF';
    return;
  }

  if (!polygon) return;
  if (!insideArea(latitude,longitude,polygon)) {
    await setSharing(false,'共有エリア外を検知したため共有を停止しました。');
    return;
  }
  if (sending || (!force && Date.now() - lastSent < 30000)) return;

  sending = true;
  const token = shareToken;
  try {
    const written = await value(api.rpc('campus_location', {
      session_id:token,lat:latitude,lng:longitude,meters:accuracy,captured_at:position.updated_at
    }));
    if (run !== gpsRun || token !== shareToken) return;
    if (!written) {
      shareToken = null;
      savePreference();
      stopWatch();
      updateToggle();
      $('gps-status').textContent = '共有セッションが終了しました。';
      return;
    }
    lastSent = Date.now();
    $('gps-status').textContent = '共有した位置の最終取得 ' + locationTime(position);
  } catch {
    if (run === gpsRun) $('gps-status').textContent = '位置を共有できませんでした。次回の取得時に再試行します。';
  } finally {
    sending = false;
  }
}

function gpsError(error, run) {
  if (run !== gpsRun) return;
  const message = locationErrorMessage(error.code);
  showLocationProblem(message);
  if (error.code === 1 && shareToken) void setSharing(false,message);
}

const geoOptions = {enableHighAccuracy:false,maximumAge:15000,timeout:12000};

function startWatch() {
  if (!shareToken || !polygon || document.hidden || watchId !== null) return;
  const blocked = locationBlock();
  if (blocked) { showLocationProblem(blocked); return; }
  const run = gpsRun;
  try {
    watchId = navigator.geolocation.watchPosition((fix) => void processFix(fix,run), (error) => gpsError(error,run), geoOptions);
  } catch (error) {
    gpsError({code:error.name === 'SecurityError' ? 1 : 0},run);
  }
}

async function getFix(centerAfter = false) {
  const blocked = locationBlock();
  if (blocked) { showLocationProblem(blocked); return; }
  const run = gpsRun;
  $('gps-status').textContent = '位置情報を取得しています…';
  try {
    await new Promise((done) => navigator.geolocation.getCurrentPosition(async (fix) => {
      try {
        await processFix(fix,run,true);
        if (centerAfter && run === gpsRun && selfFix) jumpTo(selfFix);
      } finally { done(); }
    }, (error) => { gpsError(error,run); done(); }, {...geoOptions,maximumAge:0}));
  } catch (error) {
    gpsError({code:error.name === 'SecurityError' ? 1 : 0},run);
  }
}

async function loadSharingArea() {
  if (polygon || !profile) return;
  if (areaRequest) return areaRequest;
  const turn = revision;
  areaRequest = (async () => {
    try {
      const vertices = await value(api.rpc('campus_area'));
      if (turn !== revision) return;
      if (!Array.isArray(vertices) || vertices.length < 3
          || vertices.some((pair) => !Array.isArray(pair) || pair.length !== 2 || !pair.every(Number.isFinite)
            || Math.abs(pair[0]) > 90 || Math.abs(pair[1]) > 180)) {
        areaError = 'Supabase から受け取った共有エリアの設定が無効です。管理者にお知らせください。';
        return;
      }
      displayArea(vertices);
      polygon = vertices;
      areaError = null;
    } catch (error) {
      if (turn === revision) areaError = locationServiceError(error,'共有エリアの読み込み');
    }
  })();
  try {
    await areaRequest;
  } finally {
    if (turn === revision) areaRequest = null;
  }
}

function resetAccount(target) {
  revision++;
  refreshVersion++;
  clearTimeout(refreshTimer);
  clearTimeout(expiryTimer);
  stopWatch();
  if (channel) void api.removeChannel(channel);
  channel = null;
  pruneImages(new Set());
  user = target;
  profile = null;
  profileLoadFailed = false;
  selfFix = null;
  polygon = null;
  areaRequest = null;
  areaError = null;
  shareToken = null;
  stopPending = false;
  sharingBusy = false;
  lastSent = 0;
  relations = [];
  people.clear();
  positions.clear();
  searchResult = null;
  $('search-result').replaceChildren();
  $('search-form').reset();
  $('profile-form').reset();
  $('profile-form').elements.username.value = '';
  $('profile-avatar').replaceChildren();
  $('open-menu').replaceChildren();
  $('menu-avatar').replaceChildren();
  $('menu-name').textContent = '';
  $('my-code').textContent = '';
  $('my-email').textContent = '';
  clearTimeout(noticeTimer);
  $('notice').hidden = true;
  $('gps-status').textContent = '位置情報共有は初期状態で OFF です。';
  myLayer?.clearLayers();
  friendLayer?.clearLayers();
  setView('auth');
}

async function openApp(target, turn) {
  if (turn !== revision) return;
  let own = await value(api.from('profiles').select(profileFields + ',friend_code').eq('id',target.id).maybeSingle());
  if (turn !== revision) return;
  const name = typeof target.user_metadata?.username === 'string' ? target.user_metadata.username.trim().slice(0,32) : '';
  if (!own && name) {
    await value(api.rpc('campus_profile',{display_name:name}));
    if (turn !== revision) return;
    own = await value(api.from('profiles').select(profileFields + ',friend_code').eq('id',target.id).single());
  }
  if (turn !== revision) return;
  if (!own) { setView('onboarding'); return; }
  if (own.id !== target.id) throw new Error('Profile account mismatch');

  profile = own;
  renderProfile();
  setView('app');
  selectPage('map');
  initMap();
  renderFriends();
  const saved = JSON.parse(localStorage.getItem(sharingKey()) || '{}');
  shareToken = saved.token || null;
  stopPending = Boolean(saved.stop);
  updateToggle();
  if (stopPending) void setSharing(false);
  else if (shareToken) $('gps-status').textContent = '位置情報を取得しています…';

  channel = api.channel('campus:' + target.id,{config:{private:true}})
    .on('broadcast',{event:'refresh'},refreshSoon)
    .subscribe((status) => { if (status === 'SUBSCRIBED') refreshSoon(); });
  refreshSoon();

  await loadSharingArea();
  if (turn !== revision) return;
  if (areaError) $('gps-status').textContent = areaError;
  else startWatch();
}

function renderProfile() {
  $('profile-avatar').replaceChildren(avatar(profile));
  $('open-menu').replaceChildren(avatar(profile));
  $('menu-avatar').replaceChildren(avatar(profile));
  $('menu-name').textContent = profile.username;
  $('profile-form').elements.username.value = profile.username;
  $('my-code').textContent = currentFriendCode() ?? '';
  $('my-email').textContent = user.email;
}

async function saveProfile(event) {
  const editingUser = user.id;
  const turn = revision;
  const {username, image} = event.currentTarget.elements;
  const name = username.value.trim();
  if (!name) { show('ユーザー名を入力してください。'); return; }
  const file = image.files[0];
  const previous = profile.avatar_url;
  let path;
  if (file) {
    const inputType = avatarInputType(file);
    if (!inputType || file.size > MAX_AVATAR_INPUT_BYTES || !file.size) {
      show('10 MB 以下の JPEG、PNG、WebP、HEIC、HEIF 画像を選んでください。');
      return;
    }
    let compressed;
    try {
      compressed = await prepareAvatar(file);
    } catch (error) {
      if (turn !== revision) return;
      if (error.code === 'avatar_decode_failed') {
        show(inputType === 'heif'
          ? 'このブラウザで HEIC / HEIF 画像を読み込めませんでした。写真を JPEG に書き出してから選び直してください。'
          : '画像を読み込めませんでした。別の画像を選んでください。');
      } else {
        show('画像を保存用の形式に圧縮できませんでした。別の画像を選んでください。');
      }
      return;
    }
    if (turn !== revision) return;
    path = editingUser + '/' + crypto.randomUUID() + '.' + compressed.extension;
    await value(bucket.upload(path,compressed.blob,{contentType:compressed.blob.type}));
    if (turn !== revision) return;
  }

  let update = api.from('profiles').update(path ? {username:name,avatar_url:path} : {username:name}).eq('id',editingUser);
  if (path) {
    // Compare against the original image so concurrent edits cannot delete the active image.
    update = previous === null ? update.is('avatar_url',null) : update.eq('avatar_url',previous);
  }
  const updated = await value(update.select(profileFields + ',friend_code').maybeSingle());
  if (turn !== revision) return;
  if (!updated && path) {
    await value(bucket.remove([path]));
    if (turn !== revision) return;
    const latest = await value(api.from('profiles').select(profileFields + ',friend_code').eq('id',editingUser).single());
    if (turn !== revision) return;
    if (latest.id !== editingUser) throw new Error('Profile account mismatch');
    profile = latest;
    renderProfile();
    renderOwn();
    username.value = name;
    show('別の画面で画像が更新されました。内容を確認して、もう一度保存してください。');
    return;
  }
  if (!updated || updated.id !== editingUser || (path && updated.avatar_url !== path)) throw new Error('Profile account mismatch');
  profile = updated;
  image.value = '';
  renderProfile();
  renderOwn();
  if (path && previous?.startsWith(editingUser + '/')) {
    try {
      await value(bucket.remove([previous]));
    } catch {
      if (turn === revision) show('新しい画像は保存しましたが、旧画像を削除できませんでした。');
      return;
    }
  }
  if (turn !== revision) return;
  show('プロフィールを保存しました。');
}

async function logout() {
  if (sharingBusy) { show('共有設定の更新が終わってからログアウトしてください。'); return; }
  const turn = revision;
  if (shareToken || stopPending) await setSharing(false);
  if (turn !== revision || stopPending) return;
  await value(api.auth.signOut());
}

function authChanged(target) {
  if (user?.id === target?.id && !profileLoadFailed) return;
  resetAccount(target);
  if (!target) return;
  const turn = revision;
  // Supabase Auth callbacks must return before a request can use the session.
  setTimeout(() => openApp(target,turn).catch((error) => {
    if (turn !== revision) return;
    resetAccount(target);
    profileLoadFailed = true;
    show(messageFor(error),true);
  }),0);
}

function currentFriendCode() {
  return profile && profile.id === user?.id ? profile.friend_code : null;
}

if (!api || !L) {
  $('auth-submit').disabled = true;
  show(startupError || '地図のライブラリを読み込めませんでした。通信状況を確認して再読み込みしてください。',true);
} else {
  bind('login-mode','click',() => setAuthMode(false));
  bind('signup-mode','click',() => setAuthMode(true));
  bind('auth-form','submit',async (event) => {
    const {email,password,username} = event.currentTarget.elements;
    const credentials = {email:email.value.trim(),password:password.value};
    const name = username.value.trim();
    if (signup && !name) { show('ユーザー名を入力してください。'); return; }
    if (signup) {
      const data = await value(api.auth.signUp({...credentials,options:{data:{username:name},emailRedirectTo:location.origin + location.pathname}}));
      if (!data.session) show('確認メールのリンクを開いて登録を完了してください。',true);
    } else await value(api.auth.signInWithPassword(credentials));
    password.value = '';
  });
  bind('onboard-form','submit',async (event) => {
    const target = user;
    const turn = revision;
    if (!target) return;
    const name = event.currentTarget.elements.username.value.trim();
    if (!name) { show('ユーザー名を入力してください。'); return; }
    await value(api.rpc('campus_profile',{display_name:name}));
    await openApp(target,turn);
  });
  bind('search-form','submit',async (event) => {
    const turn = revision;
    const input = event.currentTarget.elements.code;
    const code = input.value.trim().toUpperCase();
    searchResult = null;
    $('search-result').replaceChildren();
    if (!friendCodePattern.test(code)) {
      show('相手のプロフィールに表示された、英字と数字を含む5文字のコードを入力してください。');
      return;
    }
    input.value = code;
    const result = await value(api.rpc('campus_find_friend',{code}));
    if (turn !== revision) return;
    if (result.retry_after > 0) {
      const wait = result.retry_after < 60 ? result.retry_after + '秒' : Math.ceil(result.retry_after / 60) + '分';
      $('search-result').textContent = '検索回数の上限に達しました。約' + wait + '後にお試しください。';
      return;
    }
    searchResult = result.profile;
    if (searchResult) renderSearch();
    else $('search-result').textContent = '該当するユーザーが見つかりません。';
  });
  bind('profile-form','submit',saveProfile);
  bind('copy-code','click',async () => {
    const code = currentFriendCode();
    const turn = revision;
    if (!code) return;
    await navigator.clipboard.writeText(code);
    if (turn === revision) show('フレンドコードをコピーしました。');
  });
  bind('share-code','click',async () => {
    const code = currentFriendCode();
    const turn = revision;
    if (!code) return;
    const text = 'Campus Now のフレンドコード：' + code;
    if (navigator.share) {
      try { await navigator.share({text}); } catch (error) { if (error.name !== 'AbortError') throw error; }
    } else {
      await navigator.clipboard.writeText(text);
      if (turn === revision) show('共有用のテキストをコピーしました。');
    }
  });
  for (const id of ['map-share','profile-share']) bind(id,'click',() => {
    const enabling = !shareToken && !stopPending;
    if (enabling && !confirm('共有エリア内で取得した位置を、承認済みのフレンドに最大3時間表示します。共有を開始しますか？')) return;
    return setSharing(enabling);
  });
  bind('center-me','click',() => selfFix ? jumpTo(selfFix) : getFix(true));
  bind('update-gps','click',() => getFix());
  $('open-menu').addEventListener('click', () => {
    if (!profile || $('account-menu').open) return;
    $('account-menu').showModal();
    $('open-menu').setAttribute('aria-expanded','true');
  });
  $('close-menu').addEventListener('click',closeAccountMenu);
  $('account-menu').addEventListener('click', (event) => {
    if (event.target !== event.currentTarget) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX >= bounds.right) closeAccountMenu();
  });
  $('account-menu').addEventListener('close', () => {
    if (!$('account-menu').open) $('open-menu').setAttribute('aria-expanded','false');
  });
  document.querySelectorAll('[data-logout]').forEach((node) => node.addEventListener('click', () => {
    closeAccountMenu();
    logout().catch((error) => show(messageFor(error)));
  }));
  document.querySelectorAll('[data-page]').forEach((node) => node.addEventListener('click', () => selectPage(node.dataset.page)));
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopWatch();
    else if (profile) {
      positions.clear();
      renderFriends();
      refreshSoon();
      if (stopPending) void setSharing(false);
      else startWatch();
    }
  });
  addEventListener('online', () => {
    refreshSoon();
    if (stopPending) void setSharing(false);
  });
  addEventListener('offline', () => {
    refreshVersion++;
    positions.clear();
    if (profile) renderFriends();
  });
  addEventListener('storage', (event) => {
    if (!profile || event.key !== sharingKey() || sharingBusy) return;
    const saved = JSON.parse(event.newValue || '{}');
    stopWatch();
    shareToken = saved.token || null;
    stopPending = Boolean(saved.stop);
    updateToggle();
    if (!stopPending) startWatch();
  });
  setInterval(() => {
    if (!profile || document.hidden) return;
    renderOwn();
    renderFriends();
    refreshSoon();
    if (stopPending) void setSharing(false);
  },30000);
  api.auth.onAuthStateChange((event, session) => {
    if (['INITIAL_SESSION','SIGNED_IN','SIGNED_OUT','USER_UPDATED'].includes(event)) authChanged(session?.user || null);
  });
}
