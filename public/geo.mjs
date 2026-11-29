export const SHARE_TTL = 3 * 60 * 60 * 1000;

export function insideArea(lat, lng, polygon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [a, b] = polygon[i];
    const [c, d] = polygon[j];
    const cross = (lat - a) * (d - b) - (lng - b) * (c - a);
    if (Math.abs(cross) < 1e-13 && lat >= Math.min(a,c) && lat <= Math.max(a,c)
      && lng >= Math.min(b,d) && lng <= Math.max(b,d)) return true;
    if ((b > lng) !== (d > lng) && lat < (c - a) * (lng - b) / (d - b) + a) inside = !inside;
  }
  return inside;
}

export function isFresh(location, now = Date.now()) {
  return !!location && now - Date.parse(location.updated_at) < SHARE_TTL;
}

export function locationTime(location, now = Date.now()) {
  const date = new Date(location.updated_at);
  const minutes = Math.max(0, Math.floor((now - +date) / 60000));
  const elapsed = minutes === 0 ? '1分未満前' : minutes < 60 ? minutes + '分前' : Math.floor(minutes / 60) + '時間前';
  return date.toLocaleString('ja-JP', {month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit'}) + '（' + elapsed + '）';
}
