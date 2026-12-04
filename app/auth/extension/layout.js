// Server layout for the extension sign-in pages. These URLs can carry session
// tokens, so tell the browser never to send them in a Referer header and keep
// them out of search indexes. (next.config.mjs also sets the HTTP header, which
// takes effect before the HTML is parsed.)
export const metadata = {
  referrer: 'no-referrer',
  robots: { index: false, follow: false }
}

export default function ExtensionAuthLayout({ children }) {
  return children
}
