// The launch job rewrites this text to match the app.
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function supportPage(email: string | undefined): string {
  const contact = email
    ? `Write to <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>.`
    : "Write to us through the app's settings.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Support</title>
</head>
<body>
<main>
<h1>Support</h1>
<p>Something not working, or a question about your data?</p>
<p>${contact}</p>
</main>
</body>
</html>
`;
}
