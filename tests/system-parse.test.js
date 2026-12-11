/**
 * 系统状态解析测试：Windows / macOS / Linux 三种 netstat 输出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseNetstatE, parseNetstatIb } from '../server/system.js';

test('parseNetstatE 解析英文输出', () => {
  const text = [
    'Interface Statistics',
    '',
    '                           Received            Sent',
    '',
    'Bytes                    1234567890       987654321',
    'Unicast Packets              1000             2000',
  ].join('\r\n');
  assert.deepEqual(parseNetstatE(text), { received: 1234567890, sent: 987654321 });
});

test('parseNetstatE 解析中文输出（GBK 解码后的文本）', () => {
  const text = [
    '接口统计',
    '',
    '                           接收            发送',
    '',
    '字节                   5000000000      1234567890',
    '单播数据包                   2000            3000',
  ].join('\r\n');
  assert.deepEqual(parseNetstatE(text), { received: 5000000000, sent: 1234567890 });
});

test('parseNetstatE 兜底：标签缺失时按位置取首行', () => {
  const text = ['xx', '---------', '  忽略        111        222', 'Unicast   1    2'].join('\n');
  assert.deepEqual(parseNetstatE(text), { received: 111, sent: 222 });
});

test('parseNetstatE 无数据返回 null', () => {
  assert.equal(parseNetstatE('nothing here'), null);
});

test('parseNetstatIb 累加 Ibytes / Obytes 列', () => {
  const text = [
    'Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
    'lo0       16384 <Link#1>                        1000     0     500000     1000     0     400000     0',
    'en0       1500  <Link#4>    aa:bb:cc:dd:ee:ff   2000     0    1000000     1500     0     600000     0',
  ].join('\n');
  assert.deepEqual(parseNetstatIb(text), { received: 1500000, sent: 1000000 });
});

test('parseNetstatIb 没有表头返回 null', () => {
  assert.equal(parseNetstatIb('garbage'), null);
});
