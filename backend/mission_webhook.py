"""
Purpose: Deliver a knob patch to an operator-approved HTTP coordinator.
Input: A webhook registration, host policy, commit envelope, and host secret.
Output: A bounded coordinator reply or a classified delivery failure.
"""
from __future__ import annotations

import hashlib
import hmac
import http.client
import ipaddress
import json
import os
import re
import socket
import ssl
import time
from urllib.parse import urlsplit


class DeliveryError(ValueError):
    """Delivery failure with an HTTP status and an explicit retry policy."""

    def __init__(self, message: str, status: int, *, unavailable: bool = False,
                 uncertain: bool = False) -> None:
        super().__init__(message)
        self.status = status
        self.unavailable = unavailable
        self.uncertain = uncertain


def parse_allowlist(entries: list[str]) -> tuple:
    """Accept exact DNS names or IP networks from the serving operator."""
    rules = []
    for entry in entries:
        for token in entry.split(","):
            token = token.strip().lower()
            try:
                rules.append(ipaddress.ip_network(token, strict=False))
            except ValueError:
                if not re.fullmatch(r"[a-z0-9-]+(?:\.[a-z0-9-]+)*", token):
                    raise ValueError("Webhook allowlist requires exact hosts or CIDRs")
                rules.append(token)
    return tuple(rules)


def dispatch(webhook: dict, envelope: dict, allowlist: tuple, secret_env: str) -> dict:
    """Purpose: Sign the exact request bytes and connect to a vetted address.
    Input: The registered URL, a command, and the server allowlist.
    Output: A JSON object from the coordinator.
    Note: TLS uses the original hostname. The connection uses the checked IP.
    """
    url = urlsplit(webhook["url"])
    port = url.port or (443 if url.scheme == "https" else 80)
    ip = _destination(url.hostname, port, allowlist)
    if webhook.get("secret_env_var", secret_env) != secret_env:
        raise DeliveryError("Webhook secret variable is outside the server policy", 403,
                            unavailable=True)
    secret = os.environ.get(secret_env)
    if not secret:
        raise DeliveryError("Server webhook secret is unavailable", 503, unavailable=True)
    body = json.dumps(envelope, allow_nan=False, separators=(",", ":")).encode()
    timestamp = str(int(time.time()))
    signature = hmac.new(secret.encode(), timestamp.encode() + b"." + body,
                         hashlib.sha256).hexdigest()
    timeout = webhook.get("timeout_s", 5)
    connection = http.client.HTTPConnection(url.hostname, port, timeout=timeout)
    try:
        connection.sock = socket.create_connection((str(ip), port), timeout)
        if url.scheme == "https":
            connection.sock = ssl.create_default_context().wrap_socket(
                connection.sock, server_hostname=url.hostname)
        target = (url.path or "/") + ("?" + url.query if url.query else "")
        connection.request("POST", target, body, {
            "Content-Type": "application/json", "X-Backprop-Timestamp": timestamp,
            "X-Backprop-Signature": "sha256=" + signature,
        })
        response = connection.getresponse()
        raw = response.read(256_001)
        if response.status != 200:
            detail = raw.decode(errors="replace").replace(secret, "[redacted]")[:400]
            status = response.status if 400 <= response.status <= 599 else 502
            transient = response.status >= 500 or response.status in (408, 429)
            raise DeliveryError(f"Coordinator HTTP {response.status}: {detail}", status,
                                unavailable=transient, uncertain=transient)
        if len(raw) > 256_000:
            raise DeliveryError("Coordinator response exceeds 256 KB", 502, uncertain=True)
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError("Expected an object")
        return result
    except DeliveryError:
        raise
    except (OSError, http.client.HTTPException) as error:
        raise DeliveryError(f"Coordinator unavailable ({type(error).__name__})", 504,
                            unavailable=True, uncertain=True) from None
    except (ValueError, UnicodeError) as error:
        raise DeliveryError("Invalid coordinator JSON response", 502, uncertain=True) from error
    finally:
        connection.close()


def _destination(host: str, port: int, rules: tuple):
    """Purpose: Check every resolved address before any coordinator connection.
    Input: A hostname, port, and exact host or network rules.
    Output: A numeric address. Link-local and non-unicast addresses are forbidden.
    """
    denied = DeliveryError("Webhook destination is outside the server allowlist", 403,
                           unavailable=True)
    if not rules or "%" in host:
        raise denied
    try:
        answers = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    except OSError:
        raise DeliveryError("Cannot resolve webhook host", 502, unavailable=True) from None
    addresses = []
    for answer in answers:
        address = ipaddress.ip_address(answer[4][0])
        address = getattr(address, "ipv4_mapped", None) or address
        if (address.is_link_local or address.is_multicast or address.is_unspecified
                or str(address) in {"100.100.100.200", "fd00:ec2::254"}
                or address.is_reserved and not address.is_loopback
                or not any(rule == host.lower() if isinstance(rule, str)
                           else address in rule for rule in rules)):
            raise denied
        addresses.append(address)
    if not addresses:
        raise denied
    return addresses[0]
