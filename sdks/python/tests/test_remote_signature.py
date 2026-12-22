"""Signed batches and their keys (sections §8.4)."""

from __future__ import annotations

import time
from typing import Any

import pytest
from remote_host import AT, KEY, SECRET, SHOP_CATALOG, Platform, deliver, host

from viewdat import App, Request, _json
from viewdat._remote.signature import _hmac
from viewdat.remote import ForwardTarget, RemoteKey, sign_batch, verify_signature


def test_signs_and_verifies_batches() -> None:
    sig = sign_batch("{}", KEY, now=1_766_000_000)
    assert verify_signature(sig, "{}", [KEY], now=1_766_000_100)
    assert verify_signature(sig, b"{}", [("k1", SECRET)], now=1_766_000_100)
    assert not verify_signature(sig, "{ }", [KEY], now=1_766_000_100)
    assert not verify_signature(sig, "{}", [RemoteKey("k2", SECRET)], now=1_766_000_100)
    assert not verify_signature(sig, "{}", [KEY], now=1_766_000_400)
    assert not verify_signature(None, "{}", [KEY])
    assert not verify_signature("t=x,k=k1,v1=é", "{}", [KEY])


@pytest.mark.anyio
async def test_refuses_a_batch_with_a_bad_or_old_signature() -> None:
    h = host(Platform())
    batch = {"channel": "menu:5", "ops": []}
    body = _json.dumps(batch)

    async def send(sig: str) -> int:
        return (await deliver(h, batch, sig)).status

    assert await send(sign_batch(body, ("k1", "wrong" * 8))) == 401
    assert await send(sign_batch(body, KEY, now=time.time() - 600)) == 401
    assert await send(sign_batch(body, KEY)) == 204
    get_ = await h.handle(Request("GET", "/_viewdat/remote/acme/publish"))
    assert get_.status == 405


@pytest.mark.anyio
async def test_a_remote_without_publish_keys_refuses_every_batch() -> None:
    app = App(SHOP_CATALOG, mode="production")
    app.remote("acme", **AT)
    batch = {"channel": "menu:5", "ops": []}
    assert (await deliver(app, batch)).status == 401
    assert (await deliver(app, batch, None)).status == 401


BAD_KEYS = {
    "an empty secret": ("k1", ""),
    "a short secret": ("k1", "s" * 31),
    "a short secret in bytes": ("k1", "é" * 15),  # 30 bytes
    "an empty kid": ("", SECRET),
    "a long kid": ("k" * 33, SECRET),
    "a kid with a space": ("k 1", SECRET),
    "the wrong way round": (SECRET, "k1"),
    "the wrong way round, a secret that could be a kid": (SECRET[:32], "k1"),
}


@pytest.mark.parametrize("key", BAD_KEYS.values(), ids=BAD_KEYS.keys())
@pytest.mark.parametrize("cls", [tuple, lambda k: RemoteKey(*k)], ids=["tuple", "RemoteKey"])
def test_a_publish_key_follows_the_rule_of_a_seal_key(cls: Any, key: tuple[str, str]) -> None:
    bad = cls(key)
    body, now = "{}", 1_766_000_000
    header = f"t={now},k={key[0]},v1={_hmac(key[1].encode(), now, body.encode())}"
    app = App(SHOP_CATALOG, mode="production")
    refused: list[tuple[str, Any]] = [
        ("publish key 2", lambda: app.remote("a", **AT, publish_keys=[KEY, bad])),
        ("publish key", lambda: ForwardTarget(url="https://h.test/x", key=bad)),
        ("publish key", lambda: sign_batch(body, bad, now=now)),
        ("publish key 1", lambda: verify_signature(header, body, [bad], now=now)),
        ("seal key 1", lambda: App(SHOP_CATALOG, seal_keys=[bad])),
    ]
    for name, configure in refused:
        with pytest.raises(ValueError, match=f"^{name}: its (kid|secret) must be") as e:
            configure()
        assert not any(len(part) > 2 and part in str(e.value) for part in key)
    app.remote("a", **AT)  # the refused one isn't registered


def test_a_kid_is_used_once_and_a_publish_secret_is_counted_in_bytes() -> None:
    app = App(SHOP_CATALOG, mode="production")
    two = [KEY, ("k1", SECRET + "x")]
    with pytest.raises(ValueError, match='^publish key 2: its kid "k1" is used twice'):
        app.remote("a", **AT, publish_keys=two)
    with pytest.raises(ValueError, match="used twice"):
        verify_signature(sign_batch("{}", KEY), "{}", two)
    key = ("k2", "é" * 16)  # 32 bytes, 16 characters
    app.remote("a", **AT, publish_keys=[KEY, key])
    assert verify_signature(
        sign_batch("{}", ForwardTarget("https://h.test/x", key).key), "{}", [key]
    )


@pytest.mark.parametrize("keys", [{"k1": SECRET}, ("k1", SECRET), SECRET, [("k1",)], [None]])
def test_publish_keys_are_a_list_of_tuples(keys: Any) -> None:
    with pytest.raises(TypeError, match=r"^publish key 1 isn't a \(kid, secret\) tuple$"):
        App(SHOP_CATALOG).remote("a", **AT, publish_keys=keys)
