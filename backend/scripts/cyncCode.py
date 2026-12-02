#!/usr/bin/env python3
"""Finds the sign-in code Cync emails to the account's mailbox (iCloud), for Home Assistant's Cync re-auth.

Used by backend/src/lib/cyncReauth.ts (Valkyrie signs Cync in again on its own) and by
C:/Thor/scripts/Cync-Reauth.ps1 on thor (by hand). Reads the mail over IMAP, read-only (BODY.PEEK),
with the app password in ~/.config/valkyrie/icloud-mail.json (the one ~/mail-sync/icloud_sync.py
uses). A mail rule files Cync mail in "Deleted Messages", so it looks there as well as INBOX, Junk
and Archive. The mail: From noreply@cyncsmart.com, Subject "Cync Login Verification Code",
"Your verification code is:*NNNNNN*" (seen 2026-10-26, 10-30 and 11-30). Prints only the code.
  cyncCode.py --since <unix seconds> [--wait 180]
"""
import argparse, email, imaplib, json, os, re, sys, time
from email.utils import parsedate_to_datetime

CONF = os.path.expanduser("~/.config/valkyrie/icloud-mail.json")
FOLDERS = ("INBOX", "Deleted Messages", "Junk", "Archive")

def body_text(msg):
    out = ""
    for p in msg.walk():
        if p.get_content_type() in ("text/plain", "text/html"):
            try:
                out += p.get_payload(decode=True).decode(p.get_content_charset() or "utf-8", "replace") + "\n"
            except Exception:
                pass
    return re.sub(r"<[^>]+>", " ", re.sub(r"<style.*?</style>", " ", out, flags=re.S | re.I))

def find_code(m, since):
    best = None
    day = time.strftime("%d-%b-%Y", time.gmtime(since - 86400))
    for box in FOLDERS:
        if m.select('"%s"' % box, readonly=True)[0] != "OK":
            continue
        typ, d = m.search(None, "SINCE", day, "FROM", '"cyncsmart.com"', "SUBJECT", '"Verification Code"')
        for num in (d[0].split() if d and d[0] else []):
            typ, x = m.fetch(num, "(BODY.PEEK[])")
            msg = email.message_from_bytes(x[0][1])
            try:
                when = parsedate_to_datetime(msg["Date"]).timestamp()
            except Exception:
                continue
            if when < since - 60:
                continue
            t = body_text(msg)
            hit = re.search(r"verification code is\W*(\d{6})(?!\d)", t, re.I) or re.search(r"(?<![\d#])(\d{6})(?!\d)", t)
            if hit and (best is None or when > best[0]):
                best = (when, hit.group(1))
    return best[1] if best else None

def main():
    a = argparse.ArgumentParser()
    a.add_argument("--since", type=float, required=True)
    a.add_argument("--wait", type=int, default=180)
    o = a.parse_args()
    cfg = json.load(open(CONF))
    deadline = time.time() + o.wait
    while True:
        try:
            m = imaplib.IMAP4_SSL("imap.mail.me.com", 993, timeout=30)
            try:
                m.login(cfg["user"], cfg["password"])
                code = find_code(m, o.since)
            finally:
                try:
                    m.logout()
                except Exception:
                    pass
            if code:
                print(code)
                return 0
        except Exception as e:
            print("imap: %s" % e, file=sys.stderr)
        if time.time() > deadline:
            print("no Cync code arrived", file=sys.stderr)
            return 1
        time.sleep(10)

sys.exit(main())
