# Ywiky · 프로젝트 위키 연결 / Local project wiki

**설정 → 연결 → Ywiky**에서 로컬 접근이 가능한 에이전트들을 지정하고, 그중 **실제 저장 담당 한 명**을 고릅니다. 후보로 추가하는 것만으로 컴퓨터 접근 권한이 생기지는 않습니다.

1. **프로젝트**: 연결 시 보관되지 않은 실제 프로젝트마다 대표 문서를 하나 마련합니다. 기존 대표 문서 또는 제목이 정확히 일치하는 프로젝트 문서는 재사용합니다. 다른 자료나 공용 문서는 그대로 둡니다. 새 프로젝트에도 자동으로 적용됩니다.
2. **관리자 승인**: 관리자가 최종 승인한 결정만 감사 대기에 들어갑니다. 총괄 전달, 대리 기록, 보류, 반려, 일반 보고는 포함되지 않습니다. 승인 기록은 외부 실행 지시가 아닙니다.
3. **감사**: 담당 팀원이 위키 또는 연결 화면의 ‘감사 대기’에서 원문과 승인 범위를 검토하고 확인해야 대표 문서에 추가됩니다. 검토되지 않은 항목은 보류합니다. 같은 결정은 두 번 올리지 않습니다.
4. **저장**: 담당자가 로컬 위키가 있는 컴퓨터에서 아래 도구를 실행합니다. 프로젝트별 연결 정보와 검토된 결정만 추가하며, 전체 위키나 로컬 문서 본문·경로를 서버에 보내지 않습니다. 파일을 다시 읽은 뒤에만 저장 결과가 표시됩니다. 감사팀은 나중에 지정해도 됩니다. 미지정 중에는 프로젝트 문서만 연결하고 승인 결정은 대기합니다. 브라우저만 사용하거나 컴퓨터가 꺼져 있으면 저장되지 않습니다. 확인 지연은 마지막 확인 이후 2시간이 넘었음을 뜻합니다.
5. **범위**: 양방향 미러링이 아닙니다. 관리자가 웹에서 직접 편집한 일반 문서·임의의 글은 로컬로 자동 복사하지 않습니다. 연결 해제, 보관, 이름 변경으로 기존 로컬 파일을 삭제하거나 이동하지 않습니다.

## Local setup / 로컬 설정

Use a trusted, reviewed checkout on the **assigned agent’s own machine** (macOS/Linux, Python 3.10+, standard library). An Agentyr administrator can defer choosing an audit team (projects are linked but decisions wait). The administrator confirms which active agents already have local access, and selects exactly one writer. A browser session cannot write to your vault. This tool writes ordinary Markdown to the configured [Ywiky](https://github.com/atukunare/Ywiky) projects directory, not a hosted third-party account.

Create a private JSON configuration **outside the repository**. Substitute the HTTPS origin, your assigned agent ID, a private file containing that agent’s bearer token (mode 0600), and the existing projects directory. Use the same vault location as Ywiky. Keep tokens out of command lines, version control, browser fields and logs. Never use an administrator password. The optional `files` map is keyed by project ID. Map an existing note only after verifying it belongs to that project. Without a mapping a stable `agentyr-project-ID.md` name is used. Never point two IDs at one file.

```json
{
  "origin": "https://agentyr.example.org",
  "agentId": 42,
  "tokenFile": "~/.config/agentyr/token",
  "projects": "~/wiki/projects",
  "language": "ko",
  "files": {"7": "example-project.md"}
}
```

```sh
python3 -B scripts/ywiky.py --config ~/.config/agentyr/ywiky.json --dry-run
python3 -B scripts/ywiky.py --config ~/.config/agentyr/ywiky.json
```

The first pass previews changes without writing files or receipts. Inspect the counts. The second appends project anchors and audited decisions, reads back each file and sends only project IDs, document IDs and server revisions. Configure your local agent to run the second command every 30 minutes, using an absolute script path. The site does not install a scheduler or grant filesystem permissions. Keep separate credentials on separate computers. **Pause** disables new pulls and receipts, retaining existing data. On reassignment, give the new writer its own private configuration. A new writer must verify the vault again.

If the vault is unavailable or a write fails, resolve the problem and re-run. Do not mark a download as applied. Do not remove the invisible ID markers. Do not edit a note while it is being written. A stale receipt returns 409. Choose the current owner if a 403 persists. Back up your vault before first use.

## Integration contract

- `GET /api/ywiky`: configuration and receipt summary; audit candidates are limited to the admin and the designated team.
- `PUT /api/admin/ywiky`: admin only, `{enabled:true,team,owner,capable:[...]}` or `{enabled:false}`. Finish outstanding legacy proposals before enabling.
- `GET /api/check`: `pending.ywiky` or `delta.ywiky` identifies a review or writing role. Verify the original decision first. Audit team members POST `{entryId,projectId}` to `/api/ywiky/audit/{decisionId}`. This never creates an approval. Decisions must already have a verified administrator approval. The server supplies the actual decision and scope, not reviewer-supplied text.
- `GET /api/ywiky/queue` and `POST /api/ywiky/receipt`: only the assigned active agent. A receipt is an acknowledgement by the agent, not proof that the server can independently read your files. Keep the local agent and credential trusted.
- Legacy Markdown export is separate. Turning on managed mode does not import legacy notes, old agent decisions or historical conversations. Previous links remain available.

Tests: `node scripts/test-ywiky.mjs` and `python3 -B scripts/test-ywiky.py`. No live account required.
