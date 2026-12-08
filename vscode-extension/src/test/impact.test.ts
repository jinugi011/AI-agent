import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { changedDefinitions, definitions, impactNote, skipUsageFile, usagePattern } from '../harness/impact';

test('TS: changed function signature and removed export are detected; body-only edits are not', () => {
  const before = `export function getUser(id: string): User {\n  return db.get(id);\n}\nexport const fmt = (d: Date) => d.toISOString();\nfunction _local() {}\n`;
  const after = `export function getUser(id: string, opts: Opts): User {\n  return db.get(id, opts);\n}\n`;
  const d = changedDefinitions(before, after, 'src/api/user.ts');
  assert.deepEqual(d.map((x) => [x.name, x.kind]), [['getUser', 'changed'], ['fmt', 'removed']]);
  assert.deepEqual(changedDefinitions(before, before.replace('db.get(id)', 'db.get(String(id))'), 'a.ts'), []);
});

test('TS interface fields and Java DTO fields / methods / mappings', () => {
  const ts = `export interface BizAlert {\n  alertId: string;\n  userName?: string;\n}\n`;
  const ts2 = `export interface BizAlert {\n  alertId: number;\n}\n`;
  assert.deepEqual(changedDefinitions(ts, ts2, 'types.ts').map((x) => `${x.name}:${x.kind}`), ['alertId:changed', 'userName:removed']);
  const java = `public class BizAlertService {\n  private String deptCode;\n  public List<Alert> findAlerts(String userId) {\n    return null;\n  }\n  @PostMapping("/api/bizalert/save")\n  public void save(Alert a) {}\n}\n`;
  const java2 = java.replace('findAlerts(String userId)', 'findAlerts(String userId, String dept)').replace('"/api/bizalert/save"', '"/api/bizalert/register"');
  const names = changedDefinitions(java, java2, 'BizAlertService.java').map((x) => x.name);
  assert.ok(names.includes('findAlerts'), names.join());
  assert.ok(names.includes('/api/bizalert/save'), names.join());
  assert.ok(!definitions(java, 'X.java').has('deptCode'), 'private field is file-local');
});

test('MyBatis ids, python defs, generic names ignored', () => {
  const xml = `<select id="selectAlertList" resultType="map">\n</select>`;
  assert.deepEqual(changedDefinitions(xml, '', 'AlertMapper.xml').map((x) => x.name), ['selectAlertList']);
  assert.deepEqual(changedDefinitions('def load_user(uid):\n  pass\ndef render(x):\n  pass\n', 'def load_user(uid, cache):\n  pass\n', 'u.py').map((x) => x.name), ['load_user']);
});

test('usage pattern, skip list and note', () => {
  assert.equal(usagePattern('getUser'), '\\bgetUser\\b');
  assert.ok(skipUsageFile('docs/README.md') && skipUsageFile('frontend/node_modules/x/a.js') && !skipUsageFile('src/a.ts'));
  const note = impactNote('a.ts', [{ name: 'getUser', kind: 'changed', before: 'getUser(id)', after: 'getUser(id, o)' }], new Map([['getUser', ['b.ts:3: getUser(1)']]]));
  assert.match(note, /\[영향 범위\][\s\S]*b\.ts:3/);
  assert.equal(impactNote('a.ts', [{ name: 'x', kind: 'removed', before: 'x()' }], new Map()), '');
});

test('React: removed props are detected in multi-line destructuring, props.x, Props types and classes', () => {
  const names = (a: string, b: string, p = 'Card.tsx') => changedDefinitions(a, b, p).map((d) => `${d.name}:${d.kind}:${(d.props ?? []).join('|')}`);
  // prettier 여러 줄 구조분해 (예전에는 놓쳤음)
  assert.deepEqual(names('export default function Card({\n  title,\n  onClose,\n}) {\n  return null;\n}\n', 'export default function Card({\n  title,\n}) {\n  return null;\n}\n'), ['Card:props:onClose']);
  assert.deepEqual(names('export const Card = ({\n  title,\n  onClose,\n}: CardProps) => {\n  return null;\n};\n', 'export const Card = ({\n  title,\n}: CardProps) => {\n  return null;\n};\n'), ['Card:props:onClose']);
  // 흔한 이름(onChange)도 컴포넌트 이름으로 찾으므로 잡힌다
  assert.deepEqual(names('interface CardProps {\n  title: string;\n  onChange: () => void;\n}\nexport function Card(p: CardProps) { return null }\n', 'interface CardProps {\n  title: string;\n}\nexport function Card(p: CardProps) { return null }\n'), ['Card:props:onChange']);
  assert.deepEqual(names('function Card(props) {\n  return <div onClick={props.onClose}>{props.title}</div>;\n}\n', 'function Card(props) {\n  return <div>{props.title}</div>;\n}\n', 'Card.jsx'), ['Card:props:onClose']);
  assert.deepEqual(names('export const Btn = React.memo(({\n  label,\n  onPress,\n}: Props) => <b/>);\n', 'export const Btn = React.memo(({\n  label,\n}: Props) => <b/>);\n'), ['Btn:props:onPress']);
  assert.deepEqual(names('class Card extends React.Component {\n render(){ return <i onClick={this.props.onClose}>{this.props.title}</i> }\n}\n', 'class Card extends React.Component {\n render(){ return <i>{this.props.title}</i> }\n}\n', 'Card.jsx'), ['Card:props:onClose']);
  // 본문만 바꾸면 아무것도 없음
  assert.deepEqual(names('export function Card({ title, onClose }) {\n  return <div>{title}</div>;\n}\n', 'export function Card({ title, onClose }) {\n  return <section>{title}</section>;\n}\n', 'Card.jsx'), []);
});

test('React: prop removed but still used in the same file is flagged, note points at <Comp> call sites', () => {
  const d = changedDefinitions('export function Card({\n  title,\n  onClose,\n}) {\n  return <div onClick={onClose}>{title}</div>;\n}\n', 'export function Card({\n  title,\n}) {\n  return <div onClick={onClose}>{title}</div>;\n}\n', 'Card.jsx');
  assert.deepEqual(d[0].stillUsed, ['onClose']);
  const note = impactNote('Card.jsx', d, new Map([['Card', ['Page.jsx:12: <Card title="a" onClose={close} />']]]));
  assert.match(note, /컴포넌트 `Card` 에서 prop 제거\/이름 변경: onClose/);
  assert.match(note, /Page\.jsx:12/);
  assert.match(note, /아직 onClose 를 씁니다/);
  // 사용처가 없어도 같은 파일 안의 잔여 사용은 알려 준다
  assert.match(impactNote('Card.jsx', d, new Map()), /아직 onClose/);
});
