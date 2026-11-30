#!/usr/bin/env python3
"""Independent stdlib reference encoder for the public, synthetic vector."""
import base64
import json
import struct
from pathlib import Path

vector = json.loads(Path(__file__).with_name('test_vectors.json').read_text())
c = vector['challenge']
fields = ('purpose', 'issuerKeyId', 'id', 'audience', 'account', 'session', 'device', 'association', 'browser')
assert c['v'] == 1 and c['purpose'] == 'bethany.managed-device-proof.v1'
assert c['audience'] == 'https://hub.bethanyhouse.co.ke'
result = b'BHDP' + struct.pack('B', c['v'])
for field in fields:
    value = c[field].encode('ascii')
    assert 0 < len(value) <= 128
    result += struct.pack('>H', len(value)) + value
nonce = base64.urlsafe_b64decode(c['nonce'] + '=')
assert len(nonce) == 32
assert 0 <= c['issuedAt'] < c['expiresAt'] and c['expiresAt'] - c['issuedAt'] <= 60000
result += nonce + struct.pack('>QQ', c['issuedAt'], c['expiresAt'])
assert result.hex() == vector['canonical_hex']
print('Independent Python vector: PASS')
