export function LoginPage(props: { error?: string; demo: boolean; next: string }) {
  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Sign in · Archon Mission Control</title>
        <link rel="stylesheet" href="/static/app.css" />
      </head>
      <body>
        {props.demo && (
          <div class="demo-banner" role="note">
            SYNTHETIC DEMO DATA — mock Archon and mock GitHub, no real projects
          </div>
        )}
        <main id="main" class="login">
          <h1>Archon Mission Control</h1>
          <form method="post" action="/login" class="stack card">
            <input type="hidden" name="next" value={props.next} />
            <label>
              Access token
              <input type="password" name="token" required autocomplete="current-password" />
            </label>
            {props.error && (
              <p class="flash error" role="alert">
                {props.error}
              </p>
            )}
            <button type="submit">Sign in</button>
          </form>
        </main>
      </body>
    </html>
  );
}
