export function locationBlock() {
  if (globalThis.isSecureContext !== true) {
    return location.protocol === 'https:'
      ? 'この画面はブラウザから安全な閲覧環境と認識されていません。公開リンクを Safari や Chrome で直接開いてください。'
      : '位置情報の取得には HTTPS が必要です。Netlify の https:// で始まる公開リンクを開いてください。';
  }
  const policy = document.permissionsPolicy ?? document.featurePolicy;
  if (policy?.allowsFeature?.('geolocation') === false) {
    return 'この画面の権限ポリシーで位置情報がブロックされています。公開リンクをブラウザで直接開いてください。';
  }
  if (typeof navigator.geolocation?.getCurrentPosition !== 'function'
      || typeof navigator.geolocation?.watchPosition !== 'function') {
    return 'このブラウザには位置情報を取得する機能がありません。アプリ内で開いている場合は Safari や Chrome で開き直してください。';
  }
  return null;
}

export async function locationPermission() {
  try {
    return (await navigator.permissions?.query({name:'geolocation'}))?.state;
  } catch {
    return undefined;
  }
}

export function locationErrorMessage(code) {
  if (code === 1) return locationBlock() || '位置情報の利用が許可されていません。サイトの権限と端末の位置情報設定を確認してください。アプリ内ブラウザの場合は Safari や Chrome で開き直してください。';
  if (code === 2) return '端末から位置情報を取得できませんでした。端末の位置情報サービスが有効か確認し、電波の届く場所でお試しください。';
  if (code === 3) return '位置情報の取得が時間内に完了しませんでした。「現在地を更新」でもう一度お試しください。';
  return 'ブラウザが位置情報の取得を開始できませんでした。公開リンクを Safari や Chrome で開き直してください。';
}

export function locationServiceError(error, action) {
  if (['PGRST202','42883'].includes(error?.code)) return action + 'に必要な Supabase の位置情報設定が見つかりません。';
  if (['PGRST301','PGRST303','42501','401','403'].includes(String(error?.code))) {
    return action + 'に必要な Supabase の認証またはアクセス権限を確認できません。再ログインしてお試しください。';
  }
  if (error?.code) return action + 'を Supabase が受け付けませんでした。再試行しても解消しない場合は管理者にお知らせください。';
  return action + 'のため Supabase と通信できませんでした。接続を確認して、もう一度お試しください。';
}
