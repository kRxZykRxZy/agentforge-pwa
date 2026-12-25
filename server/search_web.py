import json
import sys
import time

from ddgs import DDGS

query = sys.argv[1]
max_results = int(sys.argv[2])
last_error = None

for attempt in range(3):
    try:
        with DDGS() as ddgs:
            results = list(ddgs.text(query, max_results=max_results, backend="auto"))
        print(json.dumps(results))
        break
    except Exception as error:  # provider/backend failures are often transient
        last_error = error
        if attempt < 2:
            time.sleep(0.5 * (attempt + 1))
else:
    raise last_error
