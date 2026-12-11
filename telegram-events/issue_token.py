"""Issue a Telegram Events credential from the Worker's HMAC_SECRET."""

import argparse
import getpass
import hmac

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("identity", help="exact entry in ALLOWED_IDENTITY")
args = parser.parse_args()
identity = args.identity
if not identity or ":" in identity or any(c.isspace() for c in identity):
    parser.error("identity must be nonempty and contain no whitespace or colon")

secret = getpass.getpass("HMAC_SECRET: ")
if not secret:
    parser.error("HMAC_SECRET is empty")
token = hmac.digest(secret.encode(), identity.encode(), "sha256").hex()
print(token if identity.startswith("gh") else f"{identity}:{token}")
