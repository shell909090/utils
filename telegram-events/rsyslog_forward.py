#!/usr/bin/python3
"""Forward newline-delimited omprog records to the syslog webhook."""

import http.client
from pathlib import Path
import sys


def main(host, credential_file):
    credential = Path(credential_file).read_text().strip()
    headers = {"Authorization": "Bearer " + credential, "Content-Type": "application/json"}
    connection = http.client.HTTPSConnection(host, timeout=10)
    print("OK", flush=True)
    for record in sys.stdin.buffer:
        try:
            connection.request("POST", "/syslog", body=record, headers=headers)
            response = connection.getresponse()
            response.read()
            if response.status != 200:
                print(f"Worker returned HTTP {response.status}", file=sys.stderr)
                return 1
        except (OSError, http.client.HTTPException) as error:
            print(type(error).__name__, file=sys.stderr)
            return 1
        print("OK", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
