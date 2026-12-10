import os
import unittest
from unittest.mock import patch

import qq_digest

class CodeBuddyTests(unittest.TestCase):
    def test_child_env_removes_host_variables_preserves_path(self):
        with patch.dict(os.environ, {'CLIENT_INFO_IDE_TYPE': '1', 'HTTPS_PROXY': 'http://127.0.0.1:1'}, clear=False):
            cleaned = qq_digest.clean_child_env(os.environ)
        self.assertNotIn('CLIENT_INFO_IDE_TYPE', cleaned)
        self.assertNotIn('HTTPS_PROXY', cleaned)
        self.assertIn('PATH', cleaned)

    def test_child_env_is_pure_and_idempotent(self):
        base = {'PATH': 'keep', 'HTTPS_PROXY': 'drop', 'path': 'also-keep?'}
        before = dict(base)
        once = qq_digest.clean_child_env(base)
        twice = qq_digest.clean_child_env(once)
        self.assertEqual(base, before)
        self.assertEqual(once, twice)

if __name__ == '__main__':
    unittest.main()
