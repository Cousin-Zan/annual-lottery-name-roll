# -*- coding: utf-8 -*-
"""
幸运抽奖 · 后端 API
Python Flask + 本地 SQLite (lottery.db)，无需安装数据库服务。
启动: python backend/app.py  -> http://127.0.0.1:8000

user_list 表结构：work_no(工号) / name(姓名) / dept(部门) / is_won(是否中奖)
"""
import csv
import json
import os
import random
import sqlite3
import threading
from datetime import datetime

from flask import Flask, request, jsonify, send_file, send_from_directory

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(APP_DIR, "lottery.db")
WINNERS_CSV = os.path.join(APP_DIR, "中奖名单.csv")
LOG_FILE = os.path.join(APP_DIR, "抽奖日志.log")
FILE_LOCK = threading.Lock()
DEFAULT_AWARDS = [
    {"name": "特等奖", "prize": "", "count": 1, "rounds": 1, "roundCounts": [1]},
    {"name": "一等奖", "prize": "", "count": 3, "rounds": 1, "roundCounts": [3]},
    {"name": "二等奖", "prize": "", "count": 10, "rounds": 1, "roundCounts": [10]},
    {"name": "三等奖", "prize": "", "count": 20, "rounds": 1, "roundCounts": [20]},
]
app = Flask(__name__, static_folder=None)


def log_event(event, detail=""):
    """把抽奖过程追加到本地日志文件，并同步打印到后端控制台。"""
    line = "[%s] [%s] %s" % (datetime.now().strftime("%Y-%m-%d %H:%M:%S"), event, detail)
    with FILE_LOCK:
        with open(LOG_FILE, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    print(line, flush=True)


def get_conn():
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def sync_winners_csv():
    """以数据库为准，重新生成本地中奖名单 CSV（可直接用 Excel 打开）。"""
    conn = get_conn()
    rows = conn.execute("""
        SELECT work_no, name, dept, award, prize, round, won_at
        FROM winner_list ORDER BY won_at ASC, id ASC
    """).fetchall()
    conn.close()
    tmp = WINNERS_CSV + ".tmp"
    with FILE_LOCK:
        with open(tmp, "w", encoding="utf-8-sig", newline="") as f:
            writer = csv.writer(f)
            writer.writerow(["序号", "工号", "姓名", "部门", "奖项", "奖品", "轮次", "中奖时间"])
            for i, r in enumerate(rows, 1):
                t = datetime.fromtimestamp(r["won_at"] / 1000).strftime("%Y-%m-%d %H:%M:%S") if r["won_at"] else ""
                writer.writerow([i, r["work_no"], r["name"], r["dept"],
                                 r["award"] or "", r["prize"] or "", r["round"], t])
        os.replace(tmp, WINNERS_CSV)
    return len(rows)


def init_db():
    """首次运行自动建表；旧版本遗留字段会在启动时自动清理。"""
    conn = get_conn()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS user_list (
            work_no TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            dept TEXT NOT NULL DEFAULT '未分组',
            is_won INTEGER NOT NULL DEFAULT 0 CHECK (is_won IN (0,1))
        );
        CREATE TABLE IF NOT EXISTS lottery_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    """)
    tables = {r["name"] for r in conn.execute(
        "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
    if "winner_list" not in tables:
        conn.execute("""
            CREATE TABLE winner_list (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                work_no TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                dept TEXT,
                award TEXT,
                prize TEXT,
                round INTEGER,
                won_at INTEGER
            )
        """)
    else:
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(winner_list)").fetchall()}
        if "egg" in cols or "award" not in cols or "prize" not in cols:
            award_expr = "award" if "award" in cols else "''"
            prize_expr = "prize" if "prize" in cols else "''"
            conn.execute("PRAGMA foreign_keys = OFF")
            conn.executescript("""
                CREATE TABLE winner_list_new (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    work_no TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    dept TEXT,
                    award TEXT,
                    prize TEXT,
                    round INTEGER,
                    won_at INTEGER
                );
            """)
            conn.execute(
                "INSERT INTO winner_list_new (id, work_no, name, dept, award, prize, round, won_at) "
                "SELECT id, work_no, name, dept, %s, %s, round, won_at FROM winner_list"
                % (award_expr, prize_expr))
            conn.execute("DROP TABLE winner_list")
            conn.execute("ALTER TABLE winner_list_new RENAME TO winner_list")
            conn.execute("PRAGMA foreign_keys = ON")
    conn.commit()
    conn.close()


init_db()
sync_winners_csv()
log_event("服务启动", "数据库=%s，中奖名单=%s，抽奖日志=%s" % (DB_PATH, WINNERS_CSV, LOG_FILE))


@app.after_request
def cors(resp):
    resp.headers["Access-Control-Allow-Origin"] = "*"
    resp.headers["Access-Control-Allow-Headers"] = "Content-Type"
    resp.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    return resp


@app.before_request
def preflight():
    if request.method == "OPTIONS":
        return jsonify({"ok": True}), 200


def fail(msg, code=400):
    return jsonify({"ok": False, "error": msg}), code


def get_state(conn, key, default=None):
    row = conn.execute("SELECT value FROM lottery_state WHERE key = ?", (key,)).fetchone()
    if not row:
        return default
    try:
        return json.loads(row["value"])
    except (ValueError, TypeError):
        return default


def set_state(conn, key, value):
    conn.execute(
        "INSERT INTO lottery_state (key, value) VALUES (?, ?) "
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        (key, json.dumps(value, ensure_ascii=False)),
    )


def normalize_round_counts(count, rounds, raw=None):
    """固定每轮人数：所有轮次人数相同，总人数 = 每轮人数 × 轮数。"""
    try:
        count = max(1, min(60, int(count or 1)))
    except (TypeError, ValueError):
        count = 1
    try:
        rounds = max(1, int(rounds or 1))
    except (TypeError, ValueError):
        rounds = 1
    per_round = None
    if isinstance(raw, list) and raw:
        try:
            per_round = max(1, int(raw[0]))
        except (TypeError, ValueError):
            per_round = None
    if per_round is None:
        per_round = max(1, (count + rounds - 1) // rounds)
    per_round = max(1, min(60, per_round))
    rounds = max(1, min(rounds, 60 // per_round))
    return [per_round] * rounds


def get_awards(conn):
    awards = get_state(conn, "awards")
    if not isinstance(awards, list) or not awards:
        awards = [dict(a) for a in DEFAULT_AWARDS]
        set_state(conn, "awards", awards)
        conn.commit()
    # 兼容旧数据：补齐 rounds 与每轮人数配置
    changed = False
    for a in awards:
        try:
            count = max(1, min(60, int(a.get("count", 1) or 1)))
        except (TypeError, ValueError):
            count = 1
        try:
            rounds = max(1, min(count, int(a.get("rounds", 1) or 1)))
        except (TypeError, ValueError):
            rounds = 1
        plan = normalize_round_counts(count, rounds, a.get("roundCounts"))
        new_count = sum(plan)
        if a.get("count") != new_count or a.get("rounds") != len(plan) or a.get("roundCounts") != plan:
            a["count"] = new_count
            a["rounds"] = len(plan)
            a["roundCounts"] = plan
            changed = True
    if changed:
        set_state(conn, "awards", awards)
        conn.commit()
    return awards


def get_current_award(conn):
    awards = get_awards(conn)
    name = get_state(conn, "currentAward")
    for a in awards:
        if a.get("name") == name:
            return a
    return awards[0] if awards else {"name": "", "prize": "", "count": 0}


def award_winner_counts(conn):
    rows = conn.execute("SELECT award, COUNT(*) AS c FROM winner_list GROUP BY award").fetchall()
    return {r["award"]: r["c"] for r in rows if r["award"]}


def award_round_counts(conn):
    """每个奖项已经抽过的轮次数，用于按轮次设置分批抽取。"""
    rows = conn.execute("SELECT award, COUNT(DISTINCT round) AS c FROM winner_list GROUP BY award").fetchall()
    return {r["award"]: r["c"] for r in rows if r["award"]}


def ensure_awards(conn):
    get_awards(conn)
    if get_state(conn, "currentAward") is None:
        set_state(conn, "currentAward", DEFAULT_AWARDS[0]["name"])
        conn.commit()


def ensure_history(conn):
    """已抽过的人：中奖者 + 旧版遗留的候选记录，避免重复参与。"""
    history = get_state(conn, "drawn_history")
    if isinstance(history, list):
        return set(str(x) for x in history)
    rows = conn.execute("SELECT work_no FROM winner_list").fetchall()
    history = set(r["work_no"] for r in rows)
    set_state(conn, "drawn_history", sorted(history))
    conn.commit()
    return history


_conn = get_conn()
ensure_awards(_conn)
_conn.close()


# ---------- 健康检查 ----------
@app.route("/api/health")
def health():
    try:
        conn = get_conn()
        conn.execute("SELECT 1").fetchone()
        conn.close()
        return jsonify({"ok": True, "database": "lottery.db", "file": DB_PATH})
    except Exception as e:
        return fail("数据库不可用: " + str(e), 503)


# ---------- 当前状态 ----------
@app.route("/api/state")
def state():
    conn = get_conn()
    total = conn.execute("SELECT COUNT(*) AS c FROM user_list").fetchone()["c"]
    won = conn.execute("SELECT COUNT(*) AS c FROM user_list WHERE is_won = 1").fetchone()["c"]
    demo = get_state(conn, "demo", False)
    awards = get_awards(conn)
    current_award = get_current_award(conn)
    award_progress = award_winner_counts(conn)
    award_round_progress = award_round_counts(conn)
    history = ensure_history(conn)
    remaining = max(0, total - len(history))
    conn.close()
    return jsonify({
        "ok": True,
        "total": total,
        "won": won,
        "left": max(0, total - won),
        "remaining": remaining,
        "demo": bool(demo),
        "awards": awards,
        "currentAward": current_award,
        "awardProgress": award_progress,
        "awardRoundProgress": award_round_progress,
    })


@app.route("/api/winners")
def winners():
    conn = get_conn()
    rows = conn.execute("""
        SELECT id, work_no AS "workNo", name, dept, award, prize, round, won_at AS "wonAt"
        FROM winner_list ORDER BY won_at DESC, id DESC
    """).fetchall()
    conn.close()
    result = [dict(r) for r in rows]
    for r in result:
        r["wonAt"] = int(r["wonAt"]) if r["wonAt"] else 0
    return jsonify({"ok": True, "winners": result})


# ---------- 摇奖候选池（只读，不改变抽奖状态） ----------
@app.route("/api/roll/pool")
def roll_pool():
    """返回尚未中奖、且未参与过的人员，前端滚动时从这一堆里反复取卡片。"""
    conn = get_conn()
    history = ensure_history(conn)
    rows = conn.execute("SELECT work_no, name, dept FROM user_list WHERE is_won = 0").fetchall()
    pool = [
        {"workNo": r["work_no"], "name": r["name"], "dept": r["dept"]}
        for r in rows if r["work_no"] not in history
    ]
    random.shuffle(pool)
    conn.close()
    log_event("候选池刷新", "共 %d 人" % len(pool))
    return jsonify({"ok": True, "pool": pool, "total": len(pool)})


# ---------- 抽取（一次调用完成抽取与中奖登记） ----------
@app.route("/api/draw", methods=["POST"])
def draw():
    data = request.get_json(silent=True) or {}
    try:
        count = int(data.get("count", 1))
    except (TypeError, ValueError):
        return fail("数量必须是整数")
    if count < 1 or count > 60:
        return fail("抽取数量需在 1 ~ 60 之间")

    conn = get_conn()
    awards = get_awards(conn)
    award_name = str(data.get("award", "") or "").strip()
    valid_names = [a["name"] for a in awards]
    if award_name not in valid_names:
        award_name = get_state(conn, "currentAward") or (awards[0]["name"] if awards else "")
    if award_name not in valid_names:
        conn.close()
        return fail("请先在奖项设置中添加奖项")

    award = next((a for a in awards if a["name"] == award_name), awards[0])
    done = award_winner_counts(conn).get(award_name, 0)
    target = int(award.get("count", 0) or 0)
    rounds = max(1, int(award.get("rounds", 1) or 1))
    plan = normalize_round_counts(target, rounds, award.get("roundCounts"))
    remaining_quota = target - done
    if target < 1 or remaining_quota <= 0:
        conn.close()
        return fail("「%s」已完成 %d / %d 人，请切换到其他奖项或调整人数" % (award_name, done, target))
    # 按自定义每轮人数限制：未抽满时继续当前轮，抽满后进入下一轮
    status_rows = conn.execute(
        "SELECT round, COUNT(*) AS c FROM winner_list WHERE award = ? GROUP BY round ORDER BY round",
        (award_name,),
    ).fetchall()
    used = {int(r["round"]): int(r["c"]) for r in status_rows if r["round"] is not None}
    if used:
        ordinal = len(used)
        last_round = max(used)
        if ordinal - 1 < rounds and used[last_round] < plan[ordinal - 1]:
            round_index = ordinal - 1
            done_this_round = used[last_round]
            round_no = last_round
        else:
            round_index = ordinal
            done_this_round = 0
            round_no = ordinal + 1
    else:
        round_index = 0
        done_this_round = 0
        round_no = 1
    if round_index >= rounds:
        conn.close()
        return fail("「%s」已完成全部 %d 轮，请切换到其他奖项" % (award_name, rounds))
    remaining_in_round = plan[round_index] - done_this_round
    if remaining_in_round <= 0:
        conn.close()
        return fail("「%s」第 %d 轮的 %d 人已抽完，请切换到下一轮或调整设置" % (
            award_name, round_index + 1, plan[round_index]))
    count = min(count, remaining_quota, remaining_in_round)

    history = ensure_history(conn)
    rows = conn.execute("SELECT work_no, name, dept FROM user_list WHERE is_won = 0").fetchall()
    pool = [dict(r) for r in rows if r["work_no"] not in history]
    if not pool:
        conn.close()
        log_event("抽取失败", "抽奖池已空")
        return fail("所有人员均已抽过，请清空记录或导入新名单")

    picked = random.sample(pool, min(count, len(pool)))
    won_at = int(datetime.now().timestamp() * 1000)
    winners = []
    for p in picked:
        conn.execute("""
            INSERT INTO winner_list (work_no, name, dept, award, prize, round, won_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        """, (p["work_no"], p["name"], p["dept"], award_name,
              award.get("prize", "") or "", round_no, won_at))
        conn.execute("UPDATE user_list SET is_won = 1 WHERE work_no = ?", (p["work_no"],))
        winners.append({
            "workNo": p["work_no"], "name": p["name"], "dept": p["dept"],
            "award": award_name, "prize": award.get("prize", "") or "",
            "round": round_no, "wonAt": won_at,
        })
    history.update(p["work_no"] for p in picked)
    set_state(conn, "drawn_history", sorted(history))
    set_state(conn, "currentAward", award_name)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("抽奖", "%s（%s）第 %d 轮抽出 %d 人：%s" % (
        award_name, award.get("prize") or "奖品未填写", round_no, len(winners),
        "、".join("%s %s（%s）" % (p["workNo"], p["name"], p["dept"]) for p in winners)))
    return jsonify({
        "ok": True,
        "award": award_name,
        "roundNo": round_no,
        "winners": winners,
        "remaining": max(0, len(pool) - len(picked)),
    })


# ---------- 清空中奖记录 ----------
@app.route("/api/clear", methods=["POST"])
def clear():
    conn = get_conn()
    conn.execute("DELETE FROM winner_list")
    conn.execute("UPDATE user_list SET is_won = 0")
    conn.execute("DELETE FROM lottery_state WHERE key IN ('drawn_history', 'roundNo')")
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event("清空记录", "中奖记录与抽奖状态已重置，本地 CSV 已同步")
    return jsonify({"ok": True})


# ---------- 导入名单 ----------
def replace_roster(people, demo=False, label="导入名单"):
    """people: (work_no, name, dept) 三元组"""
    conn = get_conn()
    conn.execute("DELETE FROM winner_list")
    conn.execute("DELETE FROM user_list")
    if people:
        conn.executemany(
            "INSERT INTO user_list (work_no, name, dept, is_won) VALUES (?, ?, ?, 0)",
            people,
        )
    conn.execute("DELETE FROM lottery_state WHERE key NOT IN ('awards', 'currentAward')")
    set_state(conn, "demo", demo)
    conn.commit()
    conn.close()
    sync_winners_csv()
    log_event(label, "名单人数=%d，中奖记录与抽奖状态已重置" % len(people))


@app.route("/api/roster/import", methods=["POST"])
def import_roster():
    data = request.get_json(silent=True) or {}
    people = data.get("people")
    if not isinstance(people, list) or not people:
        return fail("人员列表为空或格式错误")
    clean = []
    seen = set()
    auto_no = 1
    for p in people:
        if not isinstance(p, dict):
            continue
        work_no = str(p.get("workNo", "")).strip()
        name = str(p.get("name", "")).strip()
        dept = str(p.get("dept", "")).strip() or "未分组"
        if not work_no:
            while 'A%05d' % auto_no in seen:
                auto_no += 1
            work_no = 'A%05d' % auto_no
        if not name or work_no in seen:
            continue
        seen.add(work_no)
        clean.append((work_no, name, dept))
        auto_no += 1
    if not clean:
        return fail("未解析到有效人员")
    if len(clean) > 20000:
        return fail("单次最多导入 20000 人")
    replace_roster(clean, False, "名单导入")
    return jsonify({"ok": True, "count": len(clean)})


def demo_rows(n=2000):
    surnames = list('王李张刘陈杨黄赵周吴徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹')
    given1 = ['伟', '芳', '娜', '敏', '静', '丽', '强', '磊', '军', '洋', '勇', '艳', '杰', '娟', '涛', '明', '超', '霞', '平', '刚', '文', '辉', '俊', '峰', '晨', '宇', '轩', '欣怡', '浩然', '子墨']
    given2 = ['华', '建', '国', '秀', '志', '小', '嘉', '一', '思', '雨', '梓', '子']
    depts = ['产品研发中心', '市场营销部', '人力资源部', '财务管理部', '客户成功部', '供应链中心', '设计中心', '数据中台', '总裁办', '行政部']
    out = []
    for i in range(n):
        s = surnames[(i * 7 + i // 13) % len(surnames)]
        g = given1[(i * 11 + i // 29) % len(given1)] + (given2[(i * 5) % len(given2)] if i % 3 == 0 else '')
        out.append(('E%05d' % (i + 1), s + g, depts[(i * 3 + i // 17) % len(depts)]))
    return out


@app.route("/api/roster/demo", methods=["POST"])
def demo_roster():
    replace_roster(demo_rows(2000), True, "演示名单生成")
    return jsonify({"ok": True, "count": 2000})


# ---------- 奖项设置 ----------
@app.route("/api/awards")
def awards_api():
    conn = get_conn()
    awards = get_awards(conn)
    current = get_current_award(conn)
    conn.close()
    return jsonify({"ok": True, "awards": awards, "current": current})


@app.route("/api/awards/save", methods=["POST"])
def save_awards():
    data = request.get_json(silent=True) or {}
    raw = data.get("awards")
    if not isinstance(raw, list):
        return fail("奖项格式错误")
    clean = []
    seen = set()
    for a in raw:
        if not isinstance(a, dict):
            continue
        name = str(a.get("name", "") or "").strip()
        prize = str(a.get("prize", "") or "").strip()
        try:
            count = int(a.get("count", 1))
        except (TypeError, ValueError):
            count = 1
        count = max(1, min(60, count))
        try:
            rounds = int(a.get("rounds", 1))
        except (TypeError, ValueError):
            rounds = 1
        rounds = max(1, rounds)
        if not name or name in seen:
            continue
        raw_plan = a.get("roundCounts")
        if isinstance(raw_plan, list) and len(raw_plan) == rounds:
            plan = []
            for value in raw_plan:
                try:
                    plan.append(max(1, int(value)))
                except (TypeError, ValueError):
                    plan.append(1)
            if len(set(plan)) != 1:
                return fail("「%s」每轮人数必须一致" % name)
        else:
            plan = normalize_round_counts(count, rounds, raw_plan)
            rounds = len(plan)
        per_round = plan[0]
        if per_round * rounds > 60:
            return fail("「%s」每轮人数 × 轮数不能超过 60" % name)
        count = per_round * rounds
        seen.add(name)
        clean.append({
            "name": name, "prize": prize, "count": count,
            "rounds": rounds, "roundCounts": plan,
        })
    if not clean:
        return fail("至少需要保留一个奖项")
    current = str(data.get("current", "") or "").strip()
    if current not in seen:
        current = clean[0]["name"]
    conn = get_conn()
    set_state(conn, "awards", clean)
    set_state(conn, "currentAward", current)
    conn.commit()
    conn.close()
    log_event("奖项设置", "共 %d 个奖项，当前奖项=%s" % (len(clean), current))
    return jsonify({"ok": True, "awards": clean, "current": current})


# ---------- 本地文件 ----------
@app.route("/api/local-files")
def local_files():
    conn = get_conn()
    winners_count = conn.execute("SELECT COUNT(*) AS c FROM winner_list").fetchone()["c"]
    conn.close()
    return jsonify({
        "ok": True,
        "winnersCsv": os.path.basename(WINNERS_CSV),
        "logFile": os.path.basename(LOG_FILE),
        "winners": winners_count,
        "logLines": sum(1 for _ in open(LOG_FILE, encoding="utf-8")) if os.path.exists(LOG_FILE) else 0,
    })


@app.route("/api/download/winners")
def download_winners():
    sync_winners_csv()
    return send_file(WINNERS_CSV, as_attachment=True, download_name="中奖名单.csv",
                     mimetype="text/csv; charset=utf-8")


@app.route("/api/download/log")
def download_log():
    if not os.path.exists(LOG_FILE):
        log_event("日志下载", "日志文件尚未生成")
    return send_file(LOG_FILE, as_attachment=True, download_name="抽奖日志.log",
                     mimetype="text/plain; charset=utf-8")


# ---------- 页面：根目录直接访问幸运抽奖 ----------
@app.route("/")
def index():
    return send_from_directory(APP_DIR, "index.html")


@app.route("/<path:filename>")
def assets(filename):
    return send_from_directory(APP_DIR, filename)


if __name__ == "__main__":
    print("幸运抽奖后端已启动: http://127.0.0.1:8000")
    print("SQLite 数据库: " + DB_PATH)
    app.run(host="127.0.0.1", port=8000, debug=False, threaded=True)
