// 공유 하네스 명세(../harness/spec)를 확장 안의 harness-spec/ 으로 복사한다 (배포본은 이 사본을 읽는다)
const fs = require('fs');
const path = require('path');
const src = path.join(__dirname, '..', '..', 'harness', 'spec');
const dst = path.join(__dirname, '..', 'harness-spec');
if (!fs.existsSync(src)) {
  console.error(`harness spec not found: ${src}`);
  process.exit(1);
}
fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true, filter: (p) => !p.includes(`${path.sep}fixtures`) });
console.log(`copied harness spec → ${path.relative(process.cwd(), dst)}`);
