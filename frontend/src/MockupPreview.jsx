import { useMemo, useState } from 'react';

function previewDocument(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  // Keep generated markup isolated and usable without external resources or scripts.
  doc.querySelectorAll('script, iframe, object, embed, base, meta[http-equiv]').forEach((node) => node.remove());
  doc.querySelectorAll('a, area').forEach((node) => {
    node.removeAttribute('href'); node.removeAttribute('xlink:href');
  });
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  doc.head.prepend(policy);
  return '<!doctype html>\n' + doc.documentElement.outerHTML;
}

export default function MockupPreview({ html, project, number }) {
  const [viewport, setViewport] = useState('desktop');
  const document = useMemo(() => previewDocument(html), [html]);

  function download() {
    const url = URL.createObjectURL(new Blob([document], { type: 'text/html;charset=utf-8' }));
    const link = window.document.createElement('a');
    link.href = url;
    link.download = `${project.replace(/[^a-zA-Z0-9_-]/g, '-') || 'project'}-mockup-${number}.html`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return <section className="pc-mockup" aria-label="HTML 목업">
    <div className="pc-mockup-toolbar"><strong>HTML 목업</strong><div className="pc-mockup-actions">
      <button type="button" className="secondary" aria-pressed={viewport === 'desktop'} onClick={() => setViewport('desktop')}>데스크톱</button>
      <button type="button" className="secondary" aria-pressed={viewport === 'mobile'} onClick={() => setViewport('mobile')}>모바일 390px</button>
      <button type="button" onClick={download}>HTML 다운로드</button>
    </div></div>
    <p className="lc-muted">화면 구성 확인용 목업입니다. 버튼·저장·API 연동은 동작하지 않습니다.</p>
    <div className="pc-mockup-stage"><iframe title={`${project} HTML 목업 ${number}`} sandbox="" referrerPolicy="no-referrer" srcDoc={document} className={viewport === 'mobile' ? 'mobile' : ''} /></div>
    <details className="pc-mockup-code"><summary>HTML 코드 보기</summary><pre><code>{document}</code></pre></details>
  </section>;
}
