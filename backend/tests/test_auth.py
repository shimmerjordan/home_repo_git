"""整站登录: 默认 admin/admin 且必须改掉; 默认拒绝, 会话、限流、钉钉回调各查一遍。不联网。"""
from __future__ import annotations

import asyncio
import os
import tempfile
import time
import unittest
from unittest import mock

os.environ.setdefault("CONFIG_PATH", os.path.join(tempfile.mkdtemp(), "config.json"))
_DB = os.path.join(tempfile.mkdtemp(), "auth.db")
os.environ.setdefault("DATABASE_URL", f"sqlite:///{_DB}")

import sys                                                        # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import httpx                                                      # noqa: E402

PASSWORD = "correct horse battery"


class AuthTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from app import auth
        from app.main import app
        from app.config import store
        cls.app, cls.auth, cls.store = app, auth, store

    def setUp(self):
        self.auth.throttle.reset()
        self._forget_password()
        self.addCleanup(self._forget_password)
        # 摘要轮数调低, 测试不用每次等半秒
        fast = mock.patch.object(self.auth, "ITERATIONS", 1000)
        fast.start()
        self.addCleanup(fast.stop)

    def _forget_password(self):
        for name in ("auth.json", "session.key"):
            self.auth._data_file(name).unlink(missing_ok=True)

    def _env(self, **extra):
        return mock.patch.dict(os.environ, {"AUTH_DISABLED": "", "TRUST_PROXY": "0", **extra})

    def _run(self, fn, **env):
        async def go():
            transport = httpx.ASGITransport(app=self.app)
            async with httpx.AsyncClient(transport=transport, base_url="http://t") as c:
                await fn(c)
        with self._env(**env):
            asyncio.run(go())

    async def _login(self, c, password=PASSWORD, username="admin", **headers):
        return await c.post("/api/auth/login", json={"username": username, "password": password}, headers=headers)

    async def _change(self, c, new, old=""):
        return await c.post("/api/auth/password", json={"old_password": old, "new_password": new})

    async def _status(self, c, token):
        c.cookies.clear()
        return (await c.get("/api/locations", headers={"cookie": f"{self.auth.COOKIE}={token}"})).status_code

    def test_can_be_turned_off(self):
        async def go(c):
            self.assertEqual((await c.get("/api/locations")).status_code, 200)
            self.assertEqual((await c.get("/api/auth/status")).json(),
                             {"enabled": False, "ok": True, "must_change": False})
        self._run(go, AUTH_DISABLED="1")

    def test_denied_without_session(self):
        async def go(c):
            for path in ("/api/locations", "/api/settings", "/api/logs", "/api/backup/list",
                         "/api/dingtalk/test", "/docs", "/openapi.json", "/api/health/", "/api/nope"):
                r = await c.get(path)
                self.assertEqual(r.status_code, 401, path)
                self.assertEqual(r.headers.get("x-login-required"), "1", path)
            r = await c.post("/api/backup/restore-upload", files={"file": ("a.zip", b"x")})
            self.assertEqual(r.status_code, 401)
            self.assertEqual((await self._change(c, PASSWORD)).status_code, 401)
            self.assertEqual((await c.get("/api/health")).status_code, 200)
            self.assertEqual((await c.get("/api/auth/status")).json(),
                             {"enabled": True, "ok": False, "must_change": False})
            self.assertTrue(self.auth.is_default())
        self._run(go)

    def test_default_password_only_opens_the_change_screen(self):
        async def go(c):
            r = await self._login(c, "admin")
            self.assertEqual(r.json(), {"ok": True, "must_change": True})
            for path in ("/api/locations", "/api/settings", "/docs"):
                r = await c.get(path)
                self.assertEqual(r.status_code, 403, path)
                self.assertEqual(r.headers.get("x-password-change"), "1", path)
            self.assertTrue((await c.get("/api/auth/status")).json()["must_change"])
            for too_short in ("admin", "1234567", ""):
                self.assertEqual((await self._change(c, too_short)).status_code, 400, too_short)
            self.assertTrue(self.auth.is_default())

            default_session = c.cookies[self.auth.COOKIE]
            r = await self._change(c, PASSWORD)
            self.assertEqual(r.status_code, 200)
            self.assertIn(self.auth.COOKIE, r.headers["set-cookie"])
            self.assertEqual((await c.get("/api/locations")).status_code, 200)
            self.assertFalse((await c.get("/api/auth/status")).json()["must_change"])
            self.assertEqual(await self._status(c, default_session), 401)
            self.assertEqual((await self._login(c, "admin")).status_code, 401)
            self.assertEqual((await self._login(c)).json(), {"ok": True, "must_change": False})
        self._run(go)

    def test_only_the_admin_account(self):
        async def go(c):
            self.assertEqual((await self._login(c, "admin", username="root")).status_code, 401)
            self.assertEqual((await self._login(c, "admin", username=" admin ")).status_code, 200)
        self._run(go)

    def test_later_changes_need_the_current_password(self):
        self.auth.set_password(PASSWORD)

        async def go(c):
            await self._login(c)
            other = self.auth.issue(now=time.time() - 60)
            r = await self._change(c, "another long one", old="wrong")
            self.assertEqual(r.status_code, 400)
            self.assertNotIn("x-login-required", r.headers)
            self.assertEqual((await self._change(c, "another long one", old=PASSWORD)).status_code, 200)
            self.assertEqual((await c.get("/api/locations")).status_code, 200)     # 本设备换了新会话
            self.assertEqual(await self._status(c, other), 401)                    # 别的设备要重新登录
            self.assertEqual((await self._login(c)).status_code, 401)
            self.assertEqual((await self._login(c, "another long one")).status_code, 200)
        self._run(go)

    def test_guessing_the_current_password_is_throttled(self):
        self.auth.set_password(PASSWORD)

        async def go(c):
            await self._login(c)
            for _ in range(5):
                self.assertEqual((await self._change(c, "another long one", old="no")).status_code, 400)
            self.assertEqual((await self._change(c, "another long one", old=PASSWORD)).status_code, 429)
        self._run(go)

    def test_password_is_stored_hashed_and_private(self):
        self.auth.set_password(PASSWORD)
        path = self.auth._data_file("auth.json")
        self.assertNotIn(PASSWORD, path.read_text())
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertTrue(self.auth.check_password(PASSWORD))
        self.assertFalse(self.auth.check_password("admin"))

    def test_damaged_password_file_never_falls_back_to_default(self):
        self.auth._data_file("auth.json").write_bytes(b"{not json")
        with self.assertRaises(ValueError):
            self.auth.check_password("admin")

    def test_deleting_the_file_resets_without_reviving_old_sessions(self):
        with self._env():
            before_change = self.auth.issue()
        self.auth.set_password(PASSWORD)
        self.auth._data_file("auth.json").unlink()

        async def go(c):
            self.assertEqual(await self._status(c, before_change), 401)
            self.assertEqual((await self._login(c, "admin")).json()["must_change"], True)
        self._run(go)

    def test_nothing_from_the_api_may_be_cached(self):
        # CDN 按扩展名缓存: 漏了这个头, 别人不登录就能拿到下载过的导出
        self.auth.set_password(PASSWORD)

        async def go(c):
            path = "/api/items/export.csv"
            self.assertEqual((await c.get(path)).headers["cache-control"], "no-store")     # 401 也是
            await self._login(c)
            r = await c.get(path)
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.headers["cache-control"], "no-store")
        self._run(go)
        self._run(go, AUTH_DISABLED="1")

    def test_cookie_flags(self):
        async def go(c):
            r = await self._login(c, "admin")
            cookie = r.headers["set-cookie"].lower()
            self.assertIn("httponly", cookie)
            self.assertIn("samesite=lax", cookie)
            self.assertNotIn("secure", cookie)
            r = await self._login(c, "admin", **{"x-forwarded-proto": "https"})
            self.assertIn("secure", r.headers["set-cookie"].lower())
            await c.post("/api/auth/logout")
            self.assertEqual((await c.get("/api/locations")).status_code, 401)
        self._run(go)

    def test_bad_and_expired_sessions(self):
        self.auth.set_password(PASSWORD)

        async def go(c):
            good = self.auth.issue()
            self.assertEqual(await self._status(c, good), 200)
            self.assertEqual(await self._status(c, good[:-1] + ("0" if good[-1] != "0" else "1")), 401)
            r = await c.get("/api/locations", headers={"cookie": f"{self.auth.COOKIE}=1.é".encode("latin-1")})
            self.assertEqual(r.status_code, 401)
            old = self.auth.issue(now=time.time() - self.auth.MAX_AGE - 10)
            self.assertEqual(await self._status(c, old), 401)
        self._run(go)

    def test_export_and_import_of_everything(self):
        """整机导入换掉了口令和会话密钥: 这一次请求不能顺手把旧会话续成新的。"""
        async def go(c):
            self.assertEqual((await c.get("/api/backup/export-all")).status_code, 401)
            await self._login(c, "admin")
            await self._change(c, PASSWORD)
            got = await c.get("/api/backup/export-all")
            self.assertEqual(got.status_code, 200)
            self.assertIn("storage-all-", got.headers["content-disposition"])
            self.assertEqual(got.headers["cache-control"], "no-store")
            package = got.content

            await self._change(c, "another password", PASSWORD)
            day_old = self.auth.issue(time.time() - self.auth.RENEW_AFTER - 60)
            c.cookies.clear()
            r = await c.post("/api/backup/restore-upload", files={"file": ("all.zip", package)},
                             data={"targets": "access"}, headers={"cookie": f"{self.auth.COOKIE}={day_old}"})
            self.assertEqual((r.status_code, r.json()["restored"]), (200, ["access"]))
            self.assertNotIn("set-cookie", r.headers)
            self.assertEqual(await self._status(c, day_old), 401)
            c.cookies.clear()
            self.assertEqual((await self._login(c, "another password")).status_code, 401)
            self.assertEqual((await self._login(c, PASSWORD)).status_code, 200)

        self._run(go)

    def test_old_session_is_renewed(self):
        self.auth.set_password(PASSWORD)

        async def go(c):
            token = self.auth.issue(now=time.time() - self.auth.RENEW_AFTER - 10)
            r = await c.get("/api/locations", headers={"cookie": f"{self.auth.COOKIE}={token}"})
            self.assertEqual(r.status_code, 200)
            self.assertIn(self.auth.COOKIE, r.headers.get("set-cookie", ""))
            c.cookies.clear()
            fresh = await c.get("/api/locations", headers={"cookie": f"{self.auth.COOKIE}={self.auth.issue()}"})
            self.assertNotIn("set-cookie", fresh.headers)
        self._run(go)

    def test_wrong_passwords_are_throttled_per_source(self):
        async def go(c):
            for _ in range(5):
                self.assertEqual((await self._login(c, "no", **{"x-real-ip": "1.1.1.1"})).status_code, 401)
            r = await self._login(c, "admin", **{"x-real-ip": "1.1.1.1"})
            self.assertEqual(r.status_code, 429)
            self.assertGreater(int(r.headers["retry-after"]), 0)
            self.assertEqual((await self._login(c, "admin", **{"x-real-ip": "2.2.2.2"})).status_code, 200)
        self._run(go)

    def test_forwarded_address_only_counts_behind_own_proxy(self):
        async def go(c):
            # 没说自己在反代后面: 来访者随手写的 X-Forwarded-For 不能换出新的额度
            for i in range(5):
                await self._login(c, "no", **{"x-forwarded-for": f"9.9.9.{i}", "x-real-ip": "1.1.1.1"})
            r = await self._login(c, "admin", **{"x-forwarded-for": "9.9.9.99", "x-real-ip": "1.1.1.1"})
            self.assertEqual(r.status_code, 429)
        self._run(go)

        async def behind(c):
            for _ in range(5):
                await self._login(c, "no", **{"x-forwarded-for": "6.6.6.6, 3.3.3.3", "x-real-ip": "172.17.0.1"})
            r = await self._login(c, "admin", **{"x-forwarded-for": "7.7.7.7, 3.3.3.3", "x-real-ip": "172.17.0.1"})
            self.assertEqual(r.status_code, 429)
            r = await self._login(c, "admin", **{"x-forwarded-for": "4.4.4.4", "x-real-ip": "172.17.0.1"})
            self.assertEqual(r.status_code, 200)
        self.auth.throttle.reset()
        self._run(behind, TRUST_PROXY="1")

    def test_total_limit_across_sources(self):
        t = self.auth.Throttle(per_key=(100, 60), total=(3, 60))
        for i in range(3):
            self.assertEqual(t.wait(str(i)), 0)
            t.fail(str(i))
        self.assertGreater(t.wait("someone new"), 0)

    def test_dingtalk_needs_sign_secret_while_login_is_on(self):
        payload = {"text": {"content": "螺丝刀在哪"}}

        async def go(c):
            r = await c.post("/api/dingtalk/webhook", json=payload)
            self.assertEqual(r.status_code, 401)
            self.assertNotIn("x-login-required", r.headers)     # 是回调自己拒的, 不是登录门

        self.store.update({"dingtalk": {"enabled": True}})
        try:
            self._run(go)
        finally:
            self.store.update({"dingtalk": {"enabled": False}})


if __name__ == "__main__":
    unittest.main()
