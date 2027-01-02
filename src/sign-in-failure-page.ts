/** Why a sign-in that came back to the app did not finish. */
export type SignInFailure = "restart" | "unconfirmed" | "denied";

const COPY = {
  en: {
    again: "Sign in again",
    restart: {
      title: "Sign-in didn't finish",
      body: "It was cancelled, took too long, or was started in another browser. Sign in again to continue.",
    },
    unconfirmed: {
      title: "Couldn't confirm your sign-in",
      body: "The sign-in service may be unavailable for a moment. Wait a little, then sign in again.",
    },
    denied: {
      title: "This sign-in wasn't accepted",
      body: "Takos Git can't use the account you signed in with. Sign in with another account, or ask the person who manages this app.",
    },
  },
  ja: {
    again: "もう一度サインイン",
    restart: {
      title: "サインインが完了しませんでした",
      body: "途中で取り消されたか、時間がかかりすぎたか、別のブラウザーで始められました。もう一度サインインしてください。",
    },
    unconfirmed: {
      title: "サインインを確認できませんでした",
      body: "サインインサービスが一時的に使えない可能性があります。少し待ってから、もう一度サインインしてください。",
    },
    denied: {
      title: "このサインインは受け付けられませんでした",
      body: "サインインしたアカウントでは Takos Git を使えません。別のアカウントでサインインするか、このアプリの管理者に確認してください。",
    },
  },
} as const;

/**
 * The page a browser sees when its sign-in fails on the way back, in the web
 * app's colours. Every word is fixed here; nothing from the request or from the
 * sign-in service is shown.
 */
export function renderSignInFailurePage(
  failure: SignInFailure,
  lang: "en" | "ja",
): string {
  const copy = COPY[lang];
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${copy[failure].title} - Takos Git</title>
<style>
  :root {
    color-scheme: light dark;
    --canvas: #ffffff; --fg: #1f2328; --fg-muted: #59636e; --action: #1f883d; --focus: #0969da;
  }
  @media (prefers-color-scheme: dark) {
    :root { --canvas: #0d1117; --fg: #f0f6fc; --fg-muted: #9198a1; --action: #238636; --focus: #1f6feb; }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; padding: 24px;
    display: flex; align-items: center; justify-content: center;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", "Hiragino Sans", "Noto Sans JP", sans-serif;
    background: var(--canvas); color: var(--fg);
  }
  main { display: flex; flex-direction: column; align-items: center; gap: 10px; max-width: 360px; text-align: center; }
  h1, p { margin: 0; }
  h1 { font-size: 18px; font-weight: 600; }
  p { font-size: 14px; line-height: 1.5; color: var(--fg-muted); }
  a {
    display: inline-flex; align-items: center; min-height: 44px; margin-top: 6px;
    padding: 5px 16px; border-radius: 6px; font-size: 14px; font-weight: 500;
    background: var(--action); color: #ffffff; text-decoration: none;
  }
  a:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
</style>
</head>
<body>
  <main>
    <img src="/icons/takos-git.svg" alt="" width="40" height="40">
    <h1>${copy[failure].title}</h1>
    <p>${copy[failure].body}</p>
    <a href="/api/auth/login">${copy.again}</a>
  </main>
</body>
</html>`;
}
