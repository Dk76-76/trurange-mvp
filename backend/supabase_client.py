import requests
from backend.api_config import SUPABASE_KEY, SUPABASE_URL


def is_supabase_configured() -> bool:
    return bool(SUPABASE_URL and SUPABASE_KEY)


def insert_row(table: str, payload: dict) -> bool:
    """Inserts a single row into Supabase REST API; returns False safely if unconfigured/failed."""
    if not is_supabase_configured():
        return False

    endpoint = f"{SUPABASE_URL.rstrip('/')}/rest/v1/{table}"
    headers = {
        "apikey": SUPABASE_KEY,
        "Authorization": f"Bearer {SUPABASE_KEY}",
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
    }
    try:
        res = requests.post(endpoint, json=payload, headers=headers, timeout=6)
        res.raise_for_status()
        return True
    except Exception as e:
        detail = res.text if "res" in locals() and res is not None else ""
        print(f"[Supabase] insert failed for '{table}': {e} | {detail}")
        return False