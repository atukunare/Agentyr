"""Use only a synthetic queue and a temporary local directory."""
import tempfile
import unittest
from pathlib import Path
from ywiky import sync


class LocalWikiTests(unittest.TestCase):
    def setUp(self):
        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        self.path = Path(d.name)
        self.cfg = dict(origin='https://example.test', agentId=2, projects=d.name, files={'1': 'existing.md'})
        self.old = self.path/'existing.md'
        self.old.write_text('# Previous note\n\nKeep this.')
        self.projects = [dict(projectId=p, name='../../remote [[image]]', docId=p+100, revision='a'*64, items=[]) for p in (1, 2)]
        self.acks = []

    def api(self, path, data=None):
        if path == 'queue':
            return dict(owner=2, projects=self.projects)
        self.assertEqual(path, 'receipt')
        self.assertEqual(list(data), ['verified'])
        for row in data['verified']:
            self.assertEqual(sorted(row), ['docId', 'projectId', 'revision'])
        self.acks.append(data)
        return dict(ok=True, count=2)

    def test_idempotent(self):
        sync(self.cfg, self.api, dry=True)
        self.assertFalse(self.acks)
        self.assertEqual(len(list(self.path.iterdir())), 1)
        sync(self.cfg, self.api)
        self.assertEqual(len(list(self.path.iterdir())), 2)
        self.assertNotIn('[[image]]', self.old.read_text())
        self.projects[0]['items'] = [dict(proposalId=3, threadId=4, title='First', body='Scope', decisionId=7)]
        self.projects[0]['revision'] = 'b'*64
        sync(self.cfg, self.api)
        before = self.old.read_bytes()
        sync(self.cfg, self.api)
        self.assertEqual(before, self.old.read_bytes())
        self.assertTrue(before.startswith(b'# Previous note\n\nKeep this.'))
        self.assertEqual(before.count(b'Scope'), 1)

    def test_link_and_path(self):
        self.cfg['files']['1'] = 'alias.md'
        (self.path/'alias.md').symlink_to(self.old)
        with self.assertRaises(ValueError):
            sync(self.cfg, self.api)
        self.cfg['files']['1'] = '../unsafe.md'
        with self.assertRaises(ValueError):
            sync(self.cfg, self.api)
        self.assertFalse(self.acks)

    def test_wrong_agent(self):
        self.cfg['agentId'] = 3
        with self.assertRaises(ValueError):
            sync(self.cfg, self.api)
        self.assertFalse(self.acks)


if __name__ == '__main__':
    unittest.main()
