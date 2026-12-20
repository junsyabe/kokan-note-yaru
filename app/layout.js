import "./globals.css";

export const metadata = {
  title: "こうかんノート",
  description: "友達と共有する日記アプリ",
};

// viewportFit: "cover" is what makes env(safe-area-inset-*) report a real
// value on iPhones with a home indicator — without it those env() calls
// (see the notification settings modal in globals.css) just resolve to 0.
export const viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({ children }) {
  return (
    <html lang="ja">
      <head>
        <link rel="preconnect" href="https://fonts.googleapis.com" />
        <link
          rel="stylesheet"
          href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;700&display=swap"
        />
        <link rel="manifest" href="/manifest.json" />
        <link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" />
        <link rel="icon" href="/icons/favicon-32.png" />
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <meta name="apple-mobile-web-app-title" content="こうかんノート" />
        <meta name="theme-color" content="#1C2430" />
      </head>
      <body>{children}</body>
    </html>
  );
}
