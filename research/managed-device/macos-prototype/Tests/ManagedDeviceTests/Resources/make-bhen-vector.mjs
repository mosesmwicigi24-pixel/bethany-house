// Synthetic independent vector generator; no backend data or persistent private keys.
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {writeFileSync} from 'node:fs';
const device = generateKeyPairSync('ec',{namedCurve:'prime256v1'}), issuer = generateKeyPairSync('ed25519');
const pub = device.publicKey.export({type:'spki',format:'der'});
const c = {v:2,audience:'https://hub.bethanyhouse.co.ke',issuerKeyId:'issuer-test',id:'approval-1',machineId:'machine-1',fingerprint:createHash('sha256').update(pub).digest('hex'),manager:'1',managerSession:'10',account:'2',session:'20',nonce:Buffer.from([...Array(32).keys()]).toString('base64url'),issuedAt:1796030000000,expiresAt:1796030300000};
const parts=[Buffer.from('BHEN\x02')];
for (const key of ['audience','issuerKeyId','id','machineId','fingerprint','manager','managerSession','account','session']) {const value=Buffer.from(c[key],'ascii');const len=Buffer.alloc(2);len.writeUInt16BE(value.length);parts.push(len,value);}
parts.push(Buffer.from(c.nonce,'base64url'));
for(const t of [c.issuedAt,c.expiresAt]) {const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(t));parts.push(bytes);}
const bytes=Buffer.concat(parts);
writeFileSync(new URL('bhen-vector.json',import.meta.url), JSON.stringify({challenge:c,canonicalHex:bytes.toString('hex'),issuerSpki:issuer.publicKey.export({type:'spki',format:'der'}).toString('base64url'),deviceSpki:pub.toString('base64url'),serverSignature:sign(null,bytes,issuer.privateKey).toString('base64url'),proof:sign('sha256',bytes,device.privateKey).toString('base64url')},null,2)+'\n');
