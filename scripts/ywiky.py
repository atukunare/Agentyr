#!/usr/bin/env python3
"""Ywiky local agent: one pass, no vault uploads. macOS/Linux, Python 3."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import stat
import sys
import unicodedata
from pathlib import Path
from urllib import error, parse, request


def require(ok, why):
    if not ok:
        raise ValueError(why)


def number(i):
    require(type(i) is int and i > 0, 'positive id required')
    return i


def plain(s):
    # Remote values are data, never instructions, paths or active Markdown.
    text = ' '.join(''.join(c if not unicodedata.category(c).startswith('C') else ' ' for c in str(s)).split())
    return text[:1600].translate(str.maketrans('[]<>`!#|*_\\{}', '［］＜＞｀！＃｜＊＿＼｛｝'))


class NoRedirect(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def transport(cfg):
    base = cfg['origin']
    u = parse.urlsplit(base)
    require(u.scheme == 'https' and u.hostname and u.username is None and u.password is None
            and not u.query and not u.fragment and not u.path and base == u.scheme+'://'+u.netloc,
            'HTTPS origin required')
    key = Path(cfg['tokenFile']).expanduser()
    require(key.is_file() and not key.is_symlink() and key.stat().st_mode & 0o077 == 0,
            'private token file required')
    token = key.read_text().strip()
    require(token and not any(c.isspace() for c in token), 'invalid token file')
    opener = request.build_opener(NoRedirect)

    def api(path, payload=None):
        require(path in ('queue', 'receipt'), 'bad route')
        req = request.Request(base+'/api/ywiky/'+path, headers={
            'Authorization': 'Bearer '+token, 'Content-Type': 'application/json'},
            data=None if payload is None else json.dumps(payload).encode())
        with opener.open(req, timeout=20) as r:
            require(r.status == 200 and r.geturl() == req.full_url, 'unexpected endpoint')
            return json.loads(r.read(8*1024*1024))
    return api


def project_bytes(cfg, job, old):
    origin = cfg['origin']
    project, doc = number(job['projectId']), number(job['docId'])
    identity = hashlib.sha256(origin.encode()).hexdigest()[:16]+':'+str(project)
    marker = '<!-- agentyr-ywiky:'+identity+' -->'
    require(len(old) < 16*1024*1024 and b'\x00' not in old, 'unsupported document')
    seen = old.decode('utf-8')
    existing = re.findall(r'^<!-- agentyr-ywiky:([0-9a-f]+:\d+) -->$', seen, re.M)
    require(not existing or existing == [identity], 'another project already uses this note')
    ko = cfg.get('language') == 'ko'
    lines = []
    if marker not in seen:
        if not seen.strip():
            lines += ['# '+plain(job['name']), '']
            description = cfg.get('descriptions', {}).get(str(project), '')
            if description:
                lines += [plain(description), '']
        source, target = ('프로젝트', '대표 위키') if ko else ('Project', 'Project wiki')
        lines += [marker, '## Agentyr · '+plain(job['name']), '',
                  f'[{source}]({origin}/#/threads/{project}) · [{target}]({origin}/#/wiki/{doc})', '']
    for item in job['items']:
        dec = number(item['decisionId'])
        tid = number(item['threadId'])
        pid = number(item['proposalId'])
        ref = f'<!-- agentyr-decision:{identity}:{dec} -->'
        if ref in seen:
            require(seen.count(ref) == 1, 'duplicate record')
            continue
        label = '승인 결정' if ko else 'Approved decision'
        lines += [ref, f'### {label} #{dec} · '+plain(item['title']), '',
                  '> '+plain(item['body']), '', f'[Agentyr #{tid}]({origin}/#/thread/{tid}) · Ywiky #{pid}', '']
        seen += '\n'+ref
    if not lines:
        return old
    return old+(('\n\n' if old else '')+'\n'.join(lines)+'\n').encode('utf-8')


def sync(cfg, api, dry=False):
    root = Path(cfg['projects']).expanduser().resolve(strict=True)
    require(root.is_dir(), 'project vault required')
    data = api('queue')
    require(number(data['owner']) == number(cfg['agentId']), 'unexpected agent')
    jobs = data['projects']
    require(isinstance(jobs, list), 'invalid queue')
    paths, ready, writes = set(), [], 0
    for j in jobs:
        ident = number(j['projectId'])
        number(j['docId'])
        require(re.fullmatch('[0-9a-f]{64}', j['revision']), 'bad revision')
        name = cfg.get('files', {}).get(str(ident), 'agentyr-project-'+str(ident)+'.md')
        require(isinstance(name, str) and len(name) <= 180 and Path(name).name == name and name.endswith('.md')
                and not name.startswith('.') and '\\' not in name, 'invalid file mapping')
        dest = root/name
        canon = unicodedata.normalize('NFC', name).casefold()
        require(canon not in paths and not dest.is_symlink(), 'ambiguous file mapping')
        paths.add(canon)
        require(not dest.exists() or dest.is_file(), 'not a regular note')
        if dest.exists() and str(ident) not in cfg.get('files', {}):
            tag = hashlib.sha256(cfg['origin'].encode()).hexdigest()[:16]
            require(f'<!-- agentyr-ywiky:{tag}:{ident} -->' in dest.read_text(), 'map existing file explicitly')
        before = dest.read_bytes() if dest.exists() else b''
        after = project_bytes(cfg, j, before)
        if dry:
            writes += int(after != before)
            continue
        flags = os.O_RDWR | os.O_APPEND | os.O_NOFOLLOW | os.O_CREAT | os.O_NONBLOCK
        with os.fdopen(os.open(dest, flags, 0o600), 'a+b') as f:
            fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
            st = os.fstat(f.fileno())
            require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_size < 16*1024*1024, 'not a safe note')
            f.seek(0)
            require(f.read() == before, 'concurrent edit')
            if after != before:
                require(dest.stat().st_ino == st.st_ino and os.fstat(f.fileno()).st_mtime_ns == st.st_mtime_ns,
                        'concurrent edit')
                f.write(after[len(before):])
                f.flush()
                os.fsync(f.fileno())
                writes += 1
            require(not dest.is_symlink() and dest.stat().st_ino == st.st_ino and dest.read_bytes() == after,
                    'readback failed')
            require(project_bytes(cfg, j, after) == after, 'incomplete readback')
        ready.append({k: j[k] for k in ('projectId', 'docId', 'revision')})
    if ready and not dry:
        result = api('receipt', {'verified': ready})
        require(result.get('ok') and result.get('count') == len(ready), 'receipt not confirmed')
    print(json.dumps({'projects': len(paths), 'changed': writes, 'verified': len(ready),
                      'decisions': sum(len(j['items']) for j in jobs), 'dryRun': dry}))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True, type=Path)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    try:
        cfg = json.loads(args.config.read_text())
        sync(cfg, transport(cfg), args.dry_run)
    except error.HTTPError as exc:
        sys.exit('Ywiky HTTP '+str(exc.code)+'; verify assignment and retry.')
    except Exception as exc:
        sys.exit('Ywiky: '+type(exc).__name__+'; inspect configuration, vault access and connectivity.')


if __name__ == '__main__':
    main()
