'use strict';

async function postPasskey(url, body) {
  const result = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await result.json().catch(() => ({}));
  if (!result.ok) throw new Error(data.error || 'しばらく待ってからもう一度お試しください。');
  return data;
}

for (const form of document.querySelectorAll('[data-passkey]')) {
  const registration = form.dataset.passkey === 'register';
  const message = form.querySelector('[role="status"]');
  const button = form.querySelector('button');
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON ||
        !window.PublicKeyCredential?.parseRequestOptionsFromJSON) {
      message.textContent = 'このブラウザではパスキーを使えません。対応するブラウザでお試しください。';
      return;
    }
    button.disabled = true;
    message.textContent = '';
    const values = Object.fromEntries(new FormData(form));
    const path = registration ? '/account/passkeys' : '/login/passkey';
    try {
      const { id, options } = await postPasskey(path + '/options', values);
      const credential = registration
        ? await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })
        : await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
      await postPasskey(path + '/verify', { id, response: credential.toJSON(), _csrf: values._csrf });
      if (registration) {
        form.reset();
        message.textContent = 'パスキーを登録しました。';
      } else {
        window.location.assign('/questions');
      }
    } catch (error) {
      message.textContent = error.name === 'NotAllowedError' ? 'パスキー操作が中断されました。' : error.message;
    } finally {
      button.disabled = false;
    }
  });
}
