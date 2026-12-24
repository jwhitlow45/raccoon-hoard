#!/usr/bin/env python3
"""The reference for m8-search.md's golden queries: Appendix H's fixture, indexed through Appendix F's write
definers, and every golden row run through the route's rules over Appendix F's read definers, as the app's role.

The route's rules here are section 5's, written over the definers' answers: the grading, the two roles of 20 places,
the retry and the client's drop. m8-search-golden.txt is what it printed, which Appendix H records. The build's
golden suite takes its fixture and rows from here, and its route must answer each row the same.

It needs psql on the PATH and a database that holds main's schema, the tables of milestones 6, 7 and 7b, or stand-ins
with their columns, and Appendix F applied, reached through psql's own environment (PGHOST, PGPORT, PGUSER,
PGPASSWORD and PGDATABASE). It deletes and writes again the fixture's two campaigns and four accounts.

    python3 docs/design/m8-search-golden.py              # load the fixture, then walk every row
    python3 docs/design/m8-search-golden.py --no-load 7  # walk row 7 alone over the loaded fixture
"""
import json, math, re, subprocess, sys, unicodedata, uuid, hashlib

def psql(sql):
    r = subprocess.run(['psql', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-f', '-'], input=sql, capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(r.stderr[-3000:])
    return r.stdout


def lit(s):
    return "'" + str(s).replace("'", "''") + "'"


def u(n):
    return '00000000-0000-4000-8000-%012d' % n


CAMP = u(700)
CAMP2 = u(790)
DANA, BREE, CORIN, VIC = u(701), u(702), u(703), u(704)

# ---------------------------------------------------------------- folding (section 5.1)

def fold(s):
    s = s.upper().lower()
    s = unicodedata.normalize('NFKD', s)
    s = ''.join(ch for ch in s if not unicodedata.category(ch).startswith('M'))
    s = s.lower().replace('\u03c2', '\u03c3')
    return ''.join(ch for ch in s if unicodedata.category(ch)[0] in 'LN')


TOKEN = re.compile(r"[\w'\u2019]+(?:-[\w'\u2019]+)*")
IRREGULAR = {'elves': 'elf', 'dwarves': 'dwarf', 'wolves': 'wolf', 'thieves': 'thief', 'knives': 'knife',
             'staves': 'staff', 'halves': 'half', 'men': 'man', 'women': 'woman', 'mice': 'mouse', 'geese': 'goose',
             'feet': 'foot', 'teeth': 'tooth', 'children': 'child', 'oxen': 'ox', 'dice': 'die', 'leaves': 'leaf',
             'lives': 'life', 'selves': 'self', 'loaves': 'loaf'}
IRREGULAR.update({v: k for k, v in list(IRREGULAR.items())})


def tokens(text):
    """Each token as (typed form, alternatives), hyphen-joined words given as their parts with the joined word."""
    out = []
    for m in TOKEN.finditer(text):
        t = m.group(0)
        if '-' in t:
            joined = fold(t)
            for part in t.split('-'):
                f = fold(part)
                if f:
                    out.append((f, [joined] if joined != f else []))
            continue
        bare = t.rstrip("'\u2019")
        if re.search(r"['\u2019]s$", bare, re.I):
            f, base = fold(bare), fold(bare[:-2])
            if f:
                out.append((f, [base] if base and base != f else []))
            continue
        f = fold(bare)
        if f:
            out.append((f, []))
    return out


def index_words(text):
    """The words a passage or name is indexed under: every typed word and its alternatives."""
    ws = []
    for f, alts in tokens(text):
        ws.append(f[:64])
        ws.extend(a[:64] for a in alts)
    return list(dict.fromkeys(ws))


def seq_words(text):
    return [f for f, _ in tokens(text)]


_lex = {}


def lexize(words):
    need = [w for w in set(words) if w not in _lex]
    if need:
        out = psql("select w, coalesce(array_to_string(ts_lexize('english_stem', w), ','), '-') from unnest(array[%s]::text[]) w;"
                   % ','.join(lit(w) for w in need))
        for line in out.splitlines():
            w, s = line.split('|', 1)
            _lex[w] = None if s == '' else (s if s != '-' else '?')
    return {w: _lex[w] for w in words}


def is_small(w):
    return lexize([w])[w] is None


def stem(w):
    s = lexize([w])[w]
    return w if s in (None, '?') else s


def name_keys(name):
    keys = []
    whole = fold(name)
    if whole:
        keys.append(whole)
    for m in re.finditer(r"[\w'\u2019]+", name):
        k = fold(name[m.start():])
        if k and k not in keys:
            keys.append(k)
    return keys[:16]


TYPE_WORDS = {'person': ['person', 'people', 'npc', 'npcs'], 'character': ['character', 'characters', 'pc', 'pcs'],
              'creature': ['creature', 'creatures', 'monster', 'monsters'], 'place': ['place', 'places'],
              'faction': ['faction', 'factions'], 'item': ['item', 'items'], 'quest': ['quest', 'quests'],
              'session': ['session', 'sessions'], 'lore': ['lore'], 'handout': ['handout', 'handouts'],
              'map': ['map', 'maps'], 'journal': ['journal', 'journals']}
COLON_TYPES = {w: t for t, ws in TYPE_WORDS.items() for w in ws}

# ---------------------------------------------------------------- the fixture (Appendix H)

pages = {}       # key -> dict
order = []


def page(key, title, type, n, audience='party', owner=None, readers=(), **kw):
    p = dict(key=key, id=u(n), title=title, type=type, audience=audience, owner=owner, readers=list(readers),
             fields=kw.get('fields', {}), links=kw.get('links', {}), other=kw.get('other', []), real=kw.get('real'),
             status=kw.get('status'), true_status=kw.get('true_status'), body=kw.get('body', []),
             secrets=kw.get('secrets', []), notes=kw.get('notes', []), log=kw.get('log', []), cover=kw.get('cover'),
             pins=kw.get('pins', []), trashed=kw.get('trashed', False), camp=kw.get('camp', 'main'))
    pages[key] = p
    order.append(key)


page('ironworkers', 'Ironworkers', 'faction', 710, other=['The Iron Guild'], fields={'based_in': None}, links={'based_in': ['saltmere']})
page('hall', "Ironworkers' Hall", 'place', 711, body=[('text', 'Seat of {ironworkers}.')])
page('ironkey', 'Iron Key', 'item', 712)
page('bram', 'Bram Coalhand', 'person', 713, links={'factions': ['ironworkers']}, body=[('text', 'Bram runs the night shift.')])
page('saltmere', 'Saltmere', 'place', 714, cover='Lanterns along a foggy quay.',
     body=[('heading', 'The docks'), ('text', '{ironworkers} hold the cranes.'), ('text', 'The ironworkers strike at dawn.'),
           ('text', '{harbormaster} greets you at {hall}.')],
     secrets=[dict(audience='dms', blocks=[('text', 'Velkarr the Hidden pays them.')])],
     notes=[dict(author=BREE, audience='party', blocks=[('text', 'Check the lanterns at the quay.')]),
            dict(author=CORIN, audience='author', blocks=[('text', 'Lanterns signal smugglers.')])])
page('harbormaster', 'The Harbormaster', 'person', 715, real='Mira Vell', status='Alive', true_status='Dead',
     body=[('text', 'She came from the south.')])
page('mirasrest', "Mira's Rest", 'place', 716)
page('miranda', 'Miranda Oakes', 'person', 717)
page('aldric', 'Ser Aldríc of Vel', 'person', 718)
page('zyn', "Zyn'tharra", 'creature', 719)
page('gruk', 'Gruk the Half-Orc', 'person', 720)
page('roomsess', 'The Session Room', 'place', 721)
page('cult', 'Black Dragon Cult', 'faction', 722, audience='dms', body=[('text', 'The black dragon wakes beneath the hill.')])
page('tales', 'Tales of the Black Dragon', 'lore', 723, body=[('text', 'A black dragon was seen over the hills.'),
                                                              ('text', 'Some say {cult} began it.')])
page('letter', "Bree's Letter", 'handout', 724, audience='chosen', readers=[BREE])
page('strike', 'Break the Strike', 'quest', 725, links={'quest_giver': ['bram']}, body=[('text', '{ironworkers} walk out at dawn.')])
page('suspicions', "Bree's Suspicions", 'lore', 726, audience='author', owner=BREE, body=[('text', 'The Ironworkers lie.')])
page('mapnotes', "Corin's Map Notes", 'lore', 727, audience='author', owner=CORIN, body=[('text', 'Tunnels under the docks.')])
page('hollis', 'Bram Hollis', 'person', 728)
page('will', 'Will Greaves', 'person', 729)
page('don', 'Don Alvaro', 'person', 730)
page('lizard', 'Lizard King', 'creature', 731)
page('elsbeth', 'Elsbeth Moor', 'person', 732, fields={'class': 'Wizard 5'})
page('alice', 'Alice Fenn', 'person', 733)
page('gazetteer', 'Places: A Gazetteer', 'lore', 734)
page('road', 'Road North', 'place', 735, body=[('text', 'An ambush waits at the ford.'), ('text', 'An elf guards the gate.'),
                                               ('text', 'The thief fled north.'), ('text', 'A goblin camp burns.'),
                                               ('text', 'A half orc guards the bridge.')])
page('journal', "Bree's Journal: Night One", 'journal', 736, owner=BREE, body=[('text', 'We saw lanterns over the water.')])
page('watch', 'Watch House', 'place', 737, body=[('text', 'Yes, sir.')],
     notes=[dict(author=BREE, audience='party', blocks=[('text', 'The guards sleep at noon.')])])
page('harbormap', 'Harbor Map', 'map', 738, pins=[dict(label="Smugglers' cove", audience='party'),
                                                  dict(target='harbormaster', audience='party'),
                                                  dict(label='Hidden cache', audience='dms'),
                                                  dict(label='My stash', audience='author', owner=BREE)])
page('oldnotes', 'Old Harbor Notes', 'lore', 739, trashed=True, body=[('text', 'Lanterns were cheaper then.')])
page('other_ironworkers', 'The Ironworkers', 'faction', 990, camp='other', body=[('text', 'Lanterns of the other town.')])
# Round 2's pages: a name `will` starts, one 4 letters miss, one a typo's letters swap, a Player's Character with a
# DM's true Status, and 22 pages that share two words with a session's entry.
page('willow', 'Willow Creek', 'place', 760)
page('duncan', 'Duncan', 'person', 761)
page('caldera', 'Caldera', 'place', 762)
page('kestrel', 'Kestrel Vane', 'character', 763, owner=BREE, status='Alive', true_status='Dead')
# Round 4's page: one a Viewer owns, only me, which only their own `o` tag reaches (D-261222-455).
page('vicbook', "Vic's Sketchbook", 'lore', 765, audience='author', owner=VIC)
for n in range(1, 23):
    page('watch%d' % n, 'Harbor Watch %d' % n, 'lore', 1950 + n)
for i, name in enumerate(['Anvil Street', 'Coal Pier', 'Foundry Row', 'Slag Heap', 'Union Bell', "Smelter's Yard",
                          'Old Forge', 'Guild Ledger']):
    body = [('text', '{ironworkers} keep a post here.'), ('text', 'Ask {harbormaster}.')]
    if name == 'Anvil Street':
        body.append(('text', 'Near {hall}.'))
    if name == 'Coal Pier':
        body += [('text', 'Rooms at {mirasrest}.'), ('text', '{don} sails at dusk.')]
    if name == 'Foundry Row':
        body.append(('text', 'Elspeth sells lamp oil.'))
    if name == 'Old Forge':
        body += [('text', '{ironkey} opens the vault.'), ('text', '{hollis} forges blades.')]
    page('link%d' % i, name, 'place', 740 + i, body=body)
page('linkh', 'Customs House', 'place', 749, body=[('text', 'Ask {harbormaster}.'), ('text', '{will} keeps the ledger.'),
                                                  ('text', 'Every ship is on the list.')])
for n in range(1, 61):
    title = {1: 'Session 1: Arrival', 10: 'Session 10: The Long Road Home', 12: 'Session 12: The Docks Riot'}.get(n, 'Session %d' % n)
    kw = dict(fields={'number': str(n)})
    if n == 12:
        kw['body'] = [('text', 'The parties met at the docks riot.')]
        kw['log'] = [dict(audience='party', blocks=[('text', '{bram} joined the strike.')]),
                     dict(audience='dms', blocks=[('text', 'Lanterns hide the smugglers signal.'), ('text', '{harbormaster} pays them.')])]
    if n == 20:
        kw['log'] = [dict(audience='party', blocks=[('text', '{elsbeth} stood the harbor watch.')])]
    if n == 3:
        kw['body'] = [('text', 'An item lay in the dust.')]
    page('s%d' % n, title, 'session', 800 + n, **kw)
for n in range(30):
    page('filler%d' % n, 'Filler %d' % n, 'lore', 1900 + n, body=[('text', 'A rumor spreads.')] * 70)
page('rumormill', 'Gossip', 'lore', 999999999999, body=[('heading', 'The Rumor Mill')])

ID = {k: p['id'] for k, p in pages.items()}
TITLE = {p['id']: p['title'] for p in pages.values()}


def card_words(names):
    ws = []
    for nm in names:
        ws.extend(index_words(nm))
    return list(dict.fromkeys(ws))


def mention_blocks(blocks, handles):
    """Each block's text with mentions left out, its marks and labels (the stored label is the target's title)."""
    out = []
    for kind, raw in blocks:
        text, marks, labels = '', [], []
        pos = 0
        for m in re.finditer(r'\{(\w+)\}', raw):
            text += raw[pos:m.start()]
            target = m.group(1)
            h = str(uuid.uuid5(uuid.NAMESPACE_URL, 'h%s%s%d' % (raw, target, len(handles))))
            handles.append((h, target))
            marks.append([len(text), h, []])
            labels.append({'handle': h, 'words': index_words(pages[target]['title'])})
            pos = m.end()
        text += raw[pos:]
        out.append((kind, text, marks, labels))
    return out


def passages_json(blocks):
    res, head, dups = [], None, {}
    for i, (kind, text, marks, labels) in enumerate(blocks):
        d = hashlib.sha256(json.dumps([kind, text, labels]).encode()).hexdigest()
        dup = dups.get(d, 0)
        dups[d] = dup + 1
        res.append(dict(digest=d, dup=dup, block=i, kind=kind, heading=head, text=text, marks=marks, labels=labels,
                        words=index_words(text)))
        if kind == 'heading':
            head = i
    return res


def C(p):
    return CAMP if p['camp'] == 'main' else CAMP2


def load():
    sql = ["set client_min_messages = warning;", "delete from campaigns where id in (%s, %s);" % (lit(CAMP), lit(CAMP2)),
           "delete from users where id in (%s);" % ','.join(lit(x) for x in (DANA, BREE, CORIN, VIC))]
    sql.append("insert into users (id, email, display_name, password_hash) values " + ','.join(
        "(%s, %s, %s, 'x')" % (lit(i), lit(n + '@golden.invalid'), lit(n)) for i, n in
        ((DANA, 'dana'), (BREE, 'bree'), (CORIN, 'corin'), (VIC, 'vic'))) + ";")
    sql.append("insert into campaigns (id, name, created_by) values (%s, 'Saltmere', %s), (%s, 'Ironhold', %s);" % (lit(CAMP), lit(DANA), lit(CAMP2), lit(DANA)))
    sql.append("insert into campaign_members (campaign_id, account_id, role) values (%s,%s,'dm'),(%s,%s,'player'),(%s,%s,'player'),(%s,%s,'viewer'),(%s,%s,'dm');"
               % (lit(CAMP), lit(DANA), lit(CAMP), lit(BREE), lit(CAMP), lit(CORIN), lit(CAMP), lit(VIC), lit(CAMP2), lit(DANA)))
    sql.append("insert into search_builds (campaign_id, version) values (%s, 1), (%s, 1);" % (lit(CAMP), lit(CAMP2)))
    for k in order:
        p = pages[k]
        sql.append("insert into pages (id, campaign_id, type, title, title_keys, audience, owner_id, readers, body) values "
                   "(%s, %s, %s, %s, %s::text[], %s, %s, %s::uuid[], '{}');" % (
                       lit(p['id']), lit(C(p)), lit(p['type']), lit(p['title']),
                       lit('{' + ','.join(name_keys(p['title'])) + '}'), lit(p['audience']),
                       lit(p['owner']) if p['owner'] else 'null', lit('{' + ','.join(p['readers']) + '}')))
    for k in order:
        p = pages[k]
        for f, v in p['fields'].items():
            if v is not None:
                sql.append("insert into page_fields (campaign_id, page_id, key, value) values (%s, %s, %s, %s);"
                           % (lit(C(p)), lit(p['id']), lit(f), lit(json.dumps(v))))
        for f, targets in p['links'].items():
            if p['fields'].get(f) is None:
                sql.append("insert into page_fields (campaign_id, page_id, key, value) values (%s, %s, %s, %s);"
                           % (lit(C(p)), lit(p['id']), lit(f), lit(json.dumps([ID[t] for t in targets]))))
        if p['other']:
            mk = sorted({x for n in p['other'] for x in name_keys(n)})
            sql.append("insert into page_fields (campaign_id, page_id, key, value, match_keys) values (%s, %s, 'other_names', %s, %s::text[]);"
                       % (lit(C(p)), lit(p['id']), lit(json.dumps(p['other'])), lit('{' + ','.join(mk) + '}')))
        if p['status']:
            sql.append("insert into page_fields (campaign_id, page_id, key, value) values (%s, %s, 'status', %s);"
                       % (lit(C(p)), lit(p['id']), lit(json.dumps(p['status'].lower()))))
        if p['real']:
            sql.append("insert into page_true_values (campaign_id, page_id, id, part, value, keys, audience) values (%s, %s, %s, 'title', %s, %s::text[], 'dms');"
                       % (lit(C(p)), lit(p['id']), lit(u(int(p['id'][-6:]) + 100000)), lit(json.dumps(p['real'])),
                          lit('{' + ','.join(name_keys(p['real'])) + '}')))
        if p['true_status']:
            sql.append("insert into page_true_values (campaign_id, page_id, id, part, value, audience) values (%s, %s, %s, 'status', %s, 'dms');"
                       % (lit(C(p)), lit(p['id']), lit(u(int(p['id'][-6:]) + 200000)), lit(json.dumps(p['true_status'].lower()))))
        for f, targets in p['links'].items():
            for t in targets:
                h = str(uuid.uuid5(uuid.NAMESPACE_URL, 'f%s%s%s' % (k, f, t)))
                sql.append("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label) "
                           "values (%s, %s, %s, %s, %s, '', 0, 0, %s);" % (lit(p['id']), lit(h), lit(C(p)), lit(f), lit(ID[t]), lit(pages[t]['title'])))
    sql.append("set hoard.account_id = ''; set hoard.preview = '';")
    for k in order:
        p = pages[k]
        sql.append("set hoard.campaign_id = %s;" % lit(C(p)))
        # Cards (D-261222-438): the page's own with its names and type, one for each other field with a value, a link
        # field's holding only its links, and one for each true value.
        names = [p['title']] + p['other']
        facts = dict(names=[dict(name=n, kind='title' if i == 0 else 'other') for i, n in enumerate(names)], type=p['type'])
        cards = [dict(part='page', facts=facts, words=dict(n=card_words(names), y=TYPE_WORDS[p['type']]))]
        for f, v in p['fields'].items():
            if v is not None:
                cards.append(dict(part=f, facts=dict(fields={f: v}), words=dict(f=index_words(str(v)))))
        for f in p['links']:
            if p['fields'].get(f) is None:
                cards.append(dict(part=f, facts={}, words={}))
        if p['status']:
            cards.append(dict(part='status', facts=dict(status=p['status'].lower()), words=dict(f=index_words(p['status']))))
        if p['real']:
            cards.append(dict(part='title', value=u(int(p['id'][-6:]) + 100000), facts=dict(names=[dict(name=p['real'], kind='real')]),
                              words=dict(n=card_words([p['real']]))))
        if p['true_status']:
            cards.append(dict(part='status', value=u(int(p['id'][-6:]) + 200000), facts=dict(status=p['true_status'].lower()),
                              words=dict(f=index_words(p['true_status']))))
        sql.append("select hoard_search_put_cards(%s, %s::jsonb);" % (lit(p['id']), lit(json.dumps(cards))))
    for k in order:
        p = pages[k]
        sql.append("set hoard.campaign_id = %s;" % lit(C(p)))
        handles = []
        docs = []
        if p['body']:
            docs.append(('body', None, mention_blocks(p['body'], handles), p['id']))
        for i, s in enumerate(p['secrets']):
            sid = u(int(p['id'][-6:]) * 10 + i + 300000)
            sql.append("insert into page_secrets (campaign_id, page_id, id, audience, readers, body, anchor, at, place) values (%s, %s, %s, %s, '{}', '{}', '\\x00', 0, %d);"
                       % (lit(C(p)), lit(p['id']), lit(sid), lit(s['audience']), i))
            docs.append(('secret', sid, mention_blocks(s['blocks'], handles), p['id']))
        for i, n in enumerate(p['notes']):
            nid = u(int(p['id'][-6:]) * 10 + i + 400000)
            sql.append("insert into page_notes (campaign_id, page_id, id, author_id, audience, body) values (%s, %s, %s, %s, %s, '{}');"
                       % (lit(C(p)), lit(p['id']), lit(nid), lit(n['author']), lit(n['audience'])))
            docs.append(('note', nid, mention_blocks(n['blocks'], handles), None))
        for i, e in enumerate(p['log']):
            eid = u(int(p['id'][-6:]) * 10 + i + 500000)
            sql.append("insert into session_log (campaign_id, page_id, id, audience, body) values (%s, %s, %s, %s, '{}');"
                       % (lit(C(p)), lit(p['id']), lit(eid), lit(e['audience'])))
            docs.append(('log', eid, mention_blocks(e['blocks'], handles), p['id']))
        for i, pin in enumerate(p['pins']):
            pid = u(int(p['id'][-6:]) * 10 + i + 600000)
            sql.append("insert into map_pins (campaign_id, page_id, id, owner_id, audience, target_id, had_target, label) values (%s, %s, %s, %s, %s, %s, %s, %s);"
                       % (lit(C(p)), lit(p['id']), lit(pid), lit(pin['owner']) if pin.get('owner') else 'null', lit(pin['audience']), lit(ID[pin['target']]) if pin.get('target') else 'null',
                          'true' if pin.get('target') else 'false', lit(pin['label']) if pin.get('label') else 'null'))
            text = pin.get('label') or ''
            docs.append(('pin', pid, [('text', text, [], [])], p['id']))
        if p['cover']:
            docs.append(('cover', None, [('description', p['cover'], [], [])], p['id']))
        for h, target in handles:
            # One link row a mention, in its document's handle space.
            pass
        hl = []
        for part, item, blocks, pg in docs:
            for kind, text, marks, labels in blocks:
                for mk in marks:
                    hl.append((part, item, mk[1]))
        for part, item, handle in hl:
            target = dict(handles)[handle]
            if part == 'note':
                sql.append("insert into note_links (campaign_id, note_id, id, target_page_id, label) values (%s, %s, %s, %s, %s);"
                           % (lit(C(p)), lit(item), lit(handle), lit(ID[target]), lit(pages[target]['title'])))
            else:
                sql.append("insert into page_links (source_page_id, id, campaign_id, source_part, target_page_id, sentence, sentence_at, sentence_len, label, source_secret, source_entry) "
                           "values (%s, %s, %s, %s, %s, '', 0, 0, %s, %s, %s);" % (
                               lit(p['id']), lit(handle), lit(C(p)), lit('log' if part == 'log' else 'body'), lit(ID[target]), lit(pages[target]['title']),
                               lit(item) if part == 'secret' else 'null', lit(item) if part == 'log' else 'null'))
        for part, item, blocks, pg in docs:
            sql.append("select hoard_search_put_passages(%s, %s, %s, %s::jsonb);" % (
                lit(pg) if pg else 'null', lit(part), lit(item) if item else 'null', lit(json.dumps(passages_json(blocks)))))
    # Appendix H: Watch House is hidden from the party after Bree wrote her note on it.
    sql.append("set hoard.campaign_id = %s;" % lit(CAMP))
    sql.append("update pages set audience = 'dms' where id = %s;" % lit(ID['watch']))
    sql.append("update pages set trashed_at = now() where id = %s;" % lit(ID['oldnotes']))
    psql('\n'.join(sql))

# ---------------------------------------------------------------- the route (sections 5.1 to 5.3)

ARTICLES = ('the', 'a', 'an')


def scope(viewer):
    acct, prev = viewer
    # D-261222-450: GOLD_WORK_MEM=64kB walks the table at the least memory a search can have, every bitmap lossy.
    mem = __import__('os').environ.get('GOLD_WORK_MEM')
    return (("set work_mem = %s; " % lit(mem) if mem else "") +
            "set role hoard_test_app; set hoard.campaign_id = %s; set hoard.account_id = %s; set hoard.preview = %s;"
            % (lit(CAMP), lit(acct), lit(prev or '')))


def rows(viewer, select):
    out = psql(scope(viewer) + "\nselect coalesce(json_agg(x), '[]') from (%s) x;" % select)
    return json.loads(out.strip() or '[]')


def damerau(a, b):
    d = {}
    for i in range(-1, len(a) + 1):
        d[(i, -1)] = i + 1
    for j in range(-1, len(b) + 1):
        d[(-1, j)] = j + 1
    for i in range(len(a)):
        for j in range(len(b)):
            cost = 0 if a[i] == b[j] else 1
            d[(i, j)] = min(d[(i - 1, j)] + 1, d[(i, j - 1)] + 1, d[(i - 1, j - 1)] + cost)
            if i and j and a[i] == b[j - 1] and a[i - 1] == b[j]:
                d[(i, j)] = min(d[(i, j)], d[(i - 2, j - 2)] + cost)
    return d[(len(a) - 1, len(b) - 1)]


def typo_ok(q, w):
    """hoard_search_typo(): 4 letters typed against a whole word of 3 to 5, then one typo to 6 letters and two from 7,
    against the whole word or its start."""
    if len(q) < 4 or q == w or w.startswith(q):
        return False
    if len(q) == 4:
        return 3 <= len(w) <= 5 and damerau(q, w) <= 1
    k = 1 if len(q) <= 6 else 2
    return damerau(q, w) <= k or any(damerau(q, w[:m]) <= k for m in range(max(1, len(q) - k), min(len(w), len(q) + k) + 1))


def typo_dist(q, w):
    """The typos between a query word and a name word, against the whole word or, from 5 letters typed, its start."""
    if len(q) == 4:
        return damerau(q, w)
    k = 1 if len(q) <= 6 else 2
    return min([damerau(q, w)] + [damerau(q, w[:m]) for m in range(max(1, len(q) - k), min(len(w), len(q) + k) + 1)])


def natural(s):
    return [(0, int(t)) if t.isdigit() else (1, t) for t in re.findall(r'\d+|\D+', fold_spaces(s))]


def fold_spaces(s):
    return ' '.join(fold(w) for w in s.split())


class Query:
    def __init__(self, text):
        self.raw = text
        self.type_filter = None
        self.phrases = []
        m = re.match(r"\s*([\w]+):\s*(.*)$", text)
        self.colon = None
        self.prefix = ''
        if m and fold(m.group(1)) in COLON_TYPES:
            self.colon = (COLON_TYPES[fold(m.group(1))], m.group(2))
            self.prefix = text[:m.start(2)]
        self.phrases = [seq_words(p) for p in re.findall(r'"([^"]+)"', text)]
        self.set_text(text)

    def set_text(self, text):
        toks = tokens(text.replace('"', ' '))[:10]
        self.slots = []
        for typed, alts in toks:
            forms = [typed] + alts
            if typed in IRREGULAR:
                forms.append(IRREGULAR[typed])
            self.slots.append(list(dict.fromkeys(forms))[:4])
        words = [f for s in self.slots for f in s]
        lexize(words)
        self.small = [is_small(s[0]) for s in self.slots]
        self.all_small = bool(self.slots) and all(self.small)
        self.req = [i for i, sm in enumerate(self.small) if self.all_small or not sm]
        self.qkey = ''.join(s[0] for s in self.slots)
        self.qkey_noart = ''.join(s[0] for s in self.slots[1:]) if len(self.slots) > 1 and self.slots[0][0] in ARTICLES else None


def slot_spans(text):
    """Each slot's place in the text as typed, as tokens() makes the slots: a hyphenated word's parts each their own,
    and whether it stands inside quotes. The retry cuts or replaces a word there, so the rest stays as typed."""
    flat = text.replace('"', ' ')
    quoted = [(m.start(1), m.end(1)) for m in re.finditer(r'"([^"]+)"', text)]
    out = []
    for m in TOKEN.finditer(flat):
        t = m.group(0)
        if '-' in t:
            pos = m.start()
            for part in t.split('-'):
                if fold(part):
                    out.append((pos, pos + len(part)))
                pos += len(part) + 1
            continue
        bare = t.rstrip("'\u2019")
        if fold(bare):
            out.append((m.start(), m.end()))
    return [(a, b, any(qa <= a and b <= qb for qa, qb in quoted)) for a, b in out[:10]]


def cut_word(text, span):
    a, b = span[0], span[1]
    if b < len(text) and text[b] == '-':
        b += 1
    elif a > 0 and text[a - 1] == '-':
        a -= 1
    return ' '.join((text[:a] + text[b:]).split())


def put_word(text, span, word):
    return text[:span[0]] + word + text[span[1]:]


def word_match(forms, words, inside_ok=True):
    """Best grade of a query word against indexed words: whole, start, stem, then inside a word from 3 letters."""
    best = None
    rank = {'whole': 0, 'start': 1, 'stem': 2, 'inside': 3}
    for f in forms:
        for w in words:
            g = None
            if w == f:
                g = 'whole'
            elif w.startswith(f):
                g = 'start'
            elif len(f) >= 3 and stem(f) == stem(w):
                g = 'stem'
            elif inside_ok and len(forms[0]) >= 3 and f in w:
                g = 'inside'
            if g and (best is None or rank[g] < rank[best]):
                best = g
    return best


def page_names(cards, title):
    """The names a viewer reads on a page's cards, the shown one first: the real name, then the title, then the rest."""
    real, other = [], []
    for c in cards:
        for n in (c['facts'] or {}).get('names', []):
            (real if n['kind'] == 'real' else other).append(n['name'])
    names = real + [title] + [n for n in other if n != title]
    return list(dict.fromkeys(names))


def page_fields(cards):
    out = []
    for c in cards:
        fa = c['facts'] or {}
        for k, v in (fa.get('fields') or {}).items():
            out.append((k, str(v)))
        if fa.get('status'):
            out.append(('status', fa['status']))
    return out


def grade_page(q, slots_idx, cards, title, ptype):
    """A page's tier for the query's words in slots_idx, its whole-word count and the name that decided it."""
    names = page_names(cards, title)
    fields = page_fields(cards)
    req = [i for i in slots_idx if i in q.req] or list(slots_idx)
    key_words = [q.slots[i][0] for i in slots_idx]
    joined = ''.join(key_words)
    noart = ''.join(key_words[1:]) if len(key_words) > 1 and key_words[0] in ARTICLES else None
    sl = list(slots_idx)
    # The query's leading article is optional while another word is not small. Each name is graded with
    # it and without it and keeps the better grade, and an article left out counts as no whole word. In a query of
    # small words alone each word is required, the article too, so `the s` stays P4 for Session 10.
    qvars = [(joined, sl)] + ([(noart, sl[1:])] if noart and not q.all_small else [])
    best = None
    for rank, n in enumerate(names):
        variants = [name_keys(n)]
        ws = seq_words(n)
        if len(ws) > 1 and ws[0] in ARTICLES:
            variants.append(name_keys(n[re.search(r"[\w'\u2019]+\W*", n).end():]))
        nw = index_words(n)
        for qk, idx in qvars:
            for nk in variants:
                if not nk:
                    continue
                if qk == nk[0]:
                    t = 1
                elif nk[0].startswith(qk):
                    t = 2
                elif any(x.startswith(qk) for x in nk[1:]):
                    t = 3
                else:
                    continue
                # A small word that matches the name whole counts too, so `the session` lists The Session Room first.
                whole = sum(1 for i in idx if word_match(q.slots[i], nw, False) == 'whole')
                cand = (t, rank, -whole, n, whole)
                if best is None or cand[:3] < best[:3]:
                    best = cand
    if best and q.phrases and not all(phrase_ok(ph, best[3]) for ph in q.phrases):
        best = None
    name_words = list(dict.fromkeys(w for n in names for w in index_words(n)))
    field_words = list(dict.fromkeys(w for k, v in fields for w in index_words(v)))
    if best:
        return dict(tier=best[0], whole=best[4], name=best[3], field=None, names=names, typos=0, start_only=False)
    kinds, whole, field_used, typos = [], 0, None, 0
    for i in req:
        forms = q.slots[i]
        g = word_match(forms, name_words)
        if g:
            kinds.append(g)
            whole += g == 'whole'
            continue
        gf = word_match(forms, field_words, False)
        if gf in ('whole', 'start'):
            kinds.append('field' if gf == 'whole' else 'field_start')
            whole += gf == 'whole'
            field_used = field_used or next(k for k, v in fields if word_match(forms, index_words(v), False))
            continue
        gt = word_match(forms, TYPE_WORDS.get(ptype, []), False)
        if gt in ('whole', 'start'):
            kinds.append('type' if gt == 'whole' else 'type_start')
            whole += gt == 'whole'
            continue
        if any(typo_ok(forms[0], w) for w in name_words):
            kinds.append('typo')
            typos += min(typo_dist(forms[0], w) for w in name_words if typo_ok(forms[0], w))
            continue
        return None
    if not kinds:
        return None
    if q.phrases and not any(all(phrase_ok(ph, n) for ph in q.phrases) for n in names):
        return None
    six = {'field', 'type', 'field_start', 'type_start'}
    tier = 'T' if 'typo' in kinds else 6 if six & set(kinds) else 5 if ('stem' in kinds or 'inside' in kinds) else 4
    # Section 5.1: a type word or field value matched only by its start makes a row only when no P1 to P5 row matched.
    return dict(tier=tier, whole=whole, name=min(names, key=len), field=field_used, names=names, typos=typos,
                start_only=bool({'field_start', 'type_start'} & set(kinds)))


def importance(viewer, ids):
    out = {}
    ids = list(ids)
    for k in range(0, len(ids), 400):
        r = rows(viewer, "select target, pages from hoard_search_link_counts(%s::uuid[])" % lit('{' + ','.join(ids[k:k + 400]) + '}'))
        for x in r:
            n = min(x['pages'], 100)
            out[x['target']] = 0 if n == 0 else int(math.log2(n)) + 1
    return out


def nearness(viewer, open_page, recent):
    near = {}
    if open_page:
        r = rows(viewer, "select l.target_page_id as t from page_links l where l.source_page_id = %s and l.target_page_id is not null "
                         "and exists (select 1 from pages p where p.id = l.source_page_id)" % lit(open_page))
        for x in set(x['t'] for x in r):
            near[x] = near.get(x, 0) + 1
    for pid in recent or []:
        near[pid] = near.get(pid, 0) + 1
    return near


def readable(viewer, ids):
    ids = [i for i in ids if i]
    if not ids:
        return {}
    r = rows(viewer, "select id, title, type from pages where id = any(%s::uuid[]) and trashed_at is null" % lit('{' + ','.join(ids) + '}'))
    return {x['id']: x for x in r}


def phrase_ok(phrase, text):
    ws = seq_words(text)
    return any(all(ws[k + j] == phrase[j] or (j == len(phrase) - 1 and ws[k + j].startswith(phrase[j])) for j in range(len(phrase)))
               for k in range(len(ws) - len(phrase) + 1))


def adjacent(q, text):
    req = [q.slots[i] for i in q.req]
    if len(req) < 2:
        return False
    ws = [w for w in seq_words(text) if not is_small(w)]
    return any(all(word_match(req[j], [ws[k + j]], False) for j in range(len(req))) for k in range(len(ws) - len(req) + 1))


def bits(m):
    return bin(m).count('1')


REAL_SHOWN = {}


def shown(viewer, pid, title, g):
    # The row's name is read under the policies as every page answer reads it, not from the cards that matched.
    if (viewer, pid) not in REAL_SHOWN:
        r = rows(viewer, "select value #>> '{}' as v from page_true_values where page_id = %s and part = 'title'" % lit(pid))
        REAL_SHOWN[(viewer, pid)] = r[0]['v'] if r else None
    real = REAL_SHOWN[(viewer, pid)]
    return '%s · also %s' % (real, title) if real else title


class Ctx:
    def __init__(self, viewer, open_page, recent, rank=True):
        self.viewer = viewer
        # D-261222-420: recent pages travel with every request, and never in a preview.
        self.near = nearness(viewer, open_page, None if viewer[1] else recent)
        self.imp = {}
        self.info = {}
        self.rank = rank            # The retry's tests ask only whether a row exists, and rank nothing

    def pages(self, ids):
        need = [i for i in ids if i and i not in self.info]
        if need:
            got = readable(self.viewer, need)
            for i in need:
                self.info[i] = got.get(i)
            more = [i for i in need if got.get(i)]
            if self.rank:
                self.imp.update(importance(self.viewer, more))
        return {i: self.info[i] for i in ids if i and self.info.get(i)}

    def key(self, pid, g):
        # Did you mean goes by fewer typos first, then as Pages does within a tier.
        return (g['tier'] if g['tier'] != 'T' else 9, g['typos'], -g['whole'], -self.near.get(pid, 0), -self.imp.get(pid, 0),
                natural(g['name']), pid)


def totals(got, field='id'):
    """Each definer's first row is its totals: its capped flag, then the rows."""
    head = [x for x in got if x.get(field) is None]
    return (bool(head[0]['capped']) if head else False), [x for x in got if x.get(field) is not None]


def card_slot(forms):
    # A word that is a type's word whole names that type, as the route sends it, so the definer's reserve
    # gives that type's pages none of the word's places.
    return dict(forms=forms, **({'type': COLON_TYPES[forms[0]]} if forms[0] in COLON_TYPES else {}))


def read_cards(ctx, q, filters):
    got = rows(ctx.viewer, "select c.page_id, c.id, c.matched, c.named, c.whole, c.joined, c.capped, s.facts, s.written_at "
                           "from hoard_search_card_ids(%s::jsonb, %s::jsonb, 400, true) c left join search_cards s on s.id = c.id"
                           % (lit(json.dumps([card_slot(f) for f in q.slots])), lit(filters)))
    ctx.cards_capped, got = totals(got)
    words = [q.slots[i][0] for i in q.req if len(q.slots[i][0]) >= 3]
    typo = []
    if words:
        typo = rows(ctx.viewer, "select t.page_id, t.id, t.typo, t.inside, t.capped, s.facts, s.written_at "
                                "from hoard_search_typo_ids(%s::text[], %s::jsonb) t left join search_cards s on s.id = t.id"
                    % (lit('{' + ','.join(words) + '}'), lit(filters)))
        _, typo = totals(typo)
    # A name matched inside a word carries its word's bit into the merge like any other match, so its page
    # can be named and lend its mentions. A typo's bit carries nothing.
    widx = [i for i in q.req if len(q.slots[i][0]) >= 3]
    for c in typo:
        c['matched'] = c['named'] = sum(1 << widx[k] for k in range(len(widx)) if (c.get('inside') or 0) >> k & 1)
    by = {}
    for c in got + typo:
        e = by.setdefault(c['page_id'], dict(cards={}, m=0, named=0, joined=False, newest=''))
        e['cards'][c['id']] = c
        e['m'] |= c.get('matched') or 0
        e['named'] |= c.get('named') or 0
        e['joined'] |= bool(c.get('joined'))
        e['newest'] = max(e['newest'], c.get('written_at') or '')
    info = ctx.pages(list(by))
    return {pid: dict(e, cards=list(e['cards'].values())) for pid, e in by.items() if pid in info}


def word_kind(forms, cards, title, ptype):
    """How one query word meets a page: by a name, a field, or only its type, and whether whole."""
    names = page_names(cards, title)
    nw = list(dict.fromkeys(w for n in names for w in index_words(n)))
    g = word_match(forms, nw)
    if g:
        return 'name', g == 'whole'
    fw = list(dict.fromkeys(w for k, v in page_fields(cards) for w in index_words(v)))
    g = word_match(forms, fw, False)
    if g in ('whole', 'start'):
        return 'field' if g == 'whole' else 'field_start', g == 'whole'
    g = word_match(forms, TYPE_WORDS.get(ptype, []), False)
    if g in ('whole', 'start'):
        return 'type' if g == 'whole' else 'type_start', g == 'whole'
    return None, False


def name_order(ctx, q, cand, any_name):
    """The 20 pages the query's words name among some candidates (D-261222-441): each word that is not small first gets its
    best 2, then the pages with the most words, each word's pages taking turns at a tie. A word's pages go by whole
    word, joined key, a name before a type or a field, then the newest card. A page met only by its type takes none,
    and a type word or field value met only by its start counts only when no P1 to P5 row matched (section 5.1)."""
    held = {}
    for pid, e in cand.items():
        info = ctx.info[pid]
        words = {}
        for i in range(len(q.slots)):
            if not e['m'] >> i & 1:
                continue
            if COLON_TYPES.get(q.slots[i][0]) == info['type']:
                continue                     # The word only says where, so it names none of these
            kind, whole = word_kind(q.slots[i], e['cards'], info['title'], info['type'])
            if kind is None or (kind.endswith('_start') and any_name):
                continue
            words[i] = (kind, whole)
        if words and any(k != 'type' for k, _ in words.values()):
            held[pid] = words
    order = {}
    for i in range(len(q.slots)):
        mine = [pid for pid, ws in held.items() if i in ws]
        mine.sort(key=lambda pid: (not held[pid][i][1], not cand[pid]['joined'], held[pid][i][0] != 'name',
                                   [-ord(c) for c in cand[pid]['newest']], pid))
        order[i] = mine
    reserve = []
    for i in range(len(q.slots)):
        if q.small[i] and not q.all_small:
            continue
        for pid in [p for p in order[i] if held[p][i][0] != 'type'][:2]:
            if pid not in reserve:
                reserve.append(pid)
    rank = {pid: min(order[i].index(pid) for i in held[pid]) for pid in held}
    rest = sorted((pid for pid in held if pid not in reserve), key=lambda pid: (-len(held[pid]), rank[pid], pid))
    top = (sorted(reserve, key=lambda pid: (rank[pid], pid)) + rest)[:20]
    return top, held, len(held) > 20


def named_pages(ctx, q, cand, cand_links, any_name, session=None):
    """The pages the words name, in two roles with 20 places each: a passage's own page, among the
    candidates the filters kept, and under a Session the session's page alone, since only its passages count, and a
    mention's target, among the candidates the viewer reads with no filter, since a filter chooses which passages
    count and never which names count as words."""
    own = {pid: e for pid, e in cand.items() if not session or pid == session}
    top, held, cut = name_order(ctx, q, own, any_name)
    top_l, held_l, cut_l = name_order(ctx, q, cand_links, any_name)
    slots = []
    one_short = len(q.slots) == 1 and len(q.slots[0][0]) <= 2
    for i, forms in enumerate(q.slots):
        sl = {'forms': forms}
        pg = [pid for pid in top if i in held[pid]]
        # Section 5.2: a one-word query of 1 or 2 letters takes no row from a mention alone, unless the word is a
        # whole word of the target's name.
        ln = []
        for pid in top_l:
            nw = [w for n in page_names(cand_links[pid]['cards'], ctx.info[pid]['title']) for w in index_words(n)]
            g = word_match(forms, nw)
            if not (g in ('whole', 'start', 'stem') or (g == 'inside' and len(forms[0]) >= 5)):
                continue
            if one_short and forms[0] not in nw:
                continue
            ln.append(pid)
        if pg:
            sl['pages'] = pg
        if ln:
            sl['links'] = ln
        if forms[0] in COLON_TYPES:
            sl['type'] = COLON_TYPES[forms[0]]
        slots.append(sl)
    return slots, cut or cut_l


def read_passages(ctx, slots, filters):
    got = rows(ctx.viewer, "select i.id, i.own, i.whole, i.by_page, i.by_link, i.by_label, i.mentions, i.capped, s.page_id, s.part, s.note_id, "
                           "s.kind, s.heading, s.block, s.text, s.written_at, n.page_id as note_page from hoard_search_passage_ids(%s::jsonb, %s::jsonb) i "
                           "left join search_passages s on s.id = i.id left join page_notes n on n.id = s.note_id" % (lit(json.dumps(slots)), lit(filters)))
    capped, got = totals(got)
    info = ctx.pages([p['page_id'] or p['note_page'] for p in got])
    for p in got:
        h = p['page_id'] or p['note_page']
        p['home'] = h if h in info else None
    return capped, got


def any_rows(r):
    return bool(r['pages'] or r['text'] or r['sections'] or r['mentions'])


def search(viewer, text, open_page=None, recent=None, statuses=None, chip=None, session=None, mode='box', retry_ok=True):
    ctx = Ctx(viewer, open_page, recent)
    res = dict(pages=[], dym=[], sections=[], mentions=None, mentions_of=None, text=[], note=None, capped=False, cut=False, exact=False)
    q = Query(text)
    if not q.slots:
        if recent is not None and not text.strip() and not viewer[1]:
            info = ctx.pages(recent)
            res['pages'] = [dict(title=info[i]['title'], tier='recent') for i in recent if i in info]
        elif text.strip():
            res['note'] = 'Type a name or a few words.'
        return res
    q, types, prefix = colon_filter(ctx, q, text, chip)
    if not q.slots:
        return res
    filters = json.dumps({k: v for k, v in (('types', types), ('statuses', statuses or []), ('session', session)) if v})
    cand = read_cards(ctx, q, filters)
    graded = {}
    for pid, e in cand.items():
        g = grade_page(q, range(len(q.slots)), e['cards'], ctx.info[pid]['title'], ctx.info[pid]['type'])
        if g:
            graded[pid] = g
    any_name = any(g['tier'] in (1, 2, 3, 4, 5) for g in graded.values())
    if any_name:
        graded = {pid: g for pid, g in graded.items() if not g['start_only']}
    res['exact'] = any(g['tier'] == 1 for g in graded.values())
    sure = sorted((pid for pid, g in graded.items() if g['tier'] != 'T'), key=lambda pid: ctx.key(pid, graded[pid]))
    typos = sorted((pid for pid, g in graded.items() if g['tier'] == 'T'), key=lambda pid: ctx.key(pid, graded[pid]))
    # A mention's targets are chosen with no filter, in a lookup of their own when a filter is set.
    cand_links = cand if filters == '{}' else read_cards(ctx, q, '{}')
    slots, res['cut'] = named_pages(ctx, q, cand, cand_links, any_name, session)
    res['capped'], passages = read_passages(ctx, slots, filters)
    if q.phrases:
        passages = [p for p in passages if all(phrase_ok(ph, p['text']) for ph in q.phrases)]
    reqm = sum(1 << i for i in q.req)
    first = sure[0] if sure else None

    def pkey(p):
        return (not adjacent(q, p['text']), (p['own'] | p['by_label'] | p['by_link']) & reqm != reqm, p['kind'] != 'heading', -bits(p['whole']),
                -ctx.near.get(p['home'], 0), -ctx.imp.get(p['home'], 0), [-ord(c) for c in (p['written_at'] or '')], p['home'] or 'z', p['id'])
    used = set()
    shown_of = None
    if first:
        t = graded[first]['tier']
        if len(q.slots) == 1 and q.small[0]:
            # D-261222-445: one small word gets Mentioned in only from 3 letters, as the whole first word of the deciding
            # name, a leading "the", "a" or "an" not counting.
            nw = seq_words(graded[first]['name'])
            if len(nw) > 1 and nw[0] in ARTICLES:
                nw = nw[1:]
            ok = len(q.slots[0][0]) >= 3 and bool(nw) and nw[0] == q.slots[0][0]
        else:
            ok = t == 1 or (t in (2, 3, 4) and len(q.qkey) >= 3 and not q.all_small)
        if ok:
            m = mentioned_in(ctx, first, graded[first], mode, types, statuses, session)
            if m['rows']:
                res['mentions'], res['mentions_of'] = m['rows'], shown(viewer, first, ctx.info[first]['title'], graded[first])
                shown_of = first
            used |= m['ids']
    # D-261222-452: the client drops a row met only by a mention when its Mentioned in is about one of the pages it
    # mentions.
    passages = [p for p in passages if p['id'] not in used and not (shown_of and p['mentions'] and shown_of in p['mentions'])]
    secs = sorted((p for p in passages if p['kind'] == 'heading'), key=pkey)
    res['sections'] = ['%s › %s' % (ctx.info[p['home']]['title'] if p['home'] else 'On a page you cannot open now', p['text'].strip()) for p in secs]
    groups = {}
    for p in passages:
        if p['kind'] == 'heading':
            continue
        groups.setdefault(p['home'] or ('note', p['note_id']), []).append(p)
    # The first Pages row's own page ranks last under Text.
    order = sorted(groups, key=lambda h: (h == first, min(pkey(p) for p in groups[h])))
    res['text'] = [ctx.info[h]['title'] if h in ctx.info else 'On a page you cannot open now' for h in order]
    res['pages'] = [dict(title=shown(viewer, pid, ctx.info[pid]['title'], graded[pid]), tier='P%d' % graded[pid]['tier'],
                         field=graded[pid]['field']) for pid in sure]
    if not any_rows(res):
        res['dym'] = [shown(viewer, pid, ctx.info[pid]['title'], graded[pid]) for pid in typos]
        # The client sends the retry, `names` with `retry: true`, once both parts came back empty and no
        # Did you mean row shows.
        if not res['dym'] and retry_ok and 1 < len(q.slots) <= 4:
            res['note'] = retry(viewer, q.raw, prefix, q, types, open_page, recent, statuses, chip, session, mode)
    return res


def colon_filter(ctx, q, text, chip):
    """A type word with a colon is a filter unless the whole text is a name's whole key, and never over a chip."""
    types = [chip] if chip else []
    if q.colon and not chip:
        whole_q = Query(text)
        cand = read_cards(ctx, whole_q, '{}')
        exact = any((grade_page(whole_q, range(len(whole_q.slots)), e['cards'], ctx.info[pid]['title'], ctx.info[pid]['type']) or {}).get('tier') == 1
                    for pid, e in cand.items())
        if not exact:
            phrases = q.phrases
            prefix = q.prefix
            types = [q.colon[0]]
            q = Query(q.colon[1])
            q.phrases = phrases
            return q, types, prefix
    return q, types, ''


def leaves_row(viewer, text, statuses, chip, session):
    """Whether a query leaves a row in any group, as the retry tests it: the lookups alone, with no
    importance, nearness, Mentioned in or snippet, the passages only when no page row matched."""
    ctx = Ctx(viewer, None, None, rank=False)
    q = Query(text)
    if not q.slots:
        return False
    q, types, _ = colon_filter(ctx, q, text, chip)
    if not q.slots:
        return False
    filters = json.dumps({k: v for k, v in (('types', types), ('statuses', statuses or []), ('session', session)) if v})
    cand = read_cards(ctx, q, filters)
    if any((grade_page(q, range(len(q.slots)), e['cards'], ctx.info[pid]['title'], ctx.info[pid]['type']) or {}).get('tier', 'T') != 'T'
           for pid, e in cand.items()):
        return True
    cand_links = cand if filters == '{}' else read_cards(ctx, q, '{}')
    slots, _ = named_pages(ctx, q, cand, cand_links, False, session)
    _, passages = read_passages(ctx, slots, filters)
    return any(all(phrase_ok(ph, p['text']) for ph in q.phrases) for p in passages)


def mentioned_in(ctx, target, g, mode, types, statuses, session):
    lf = json.dumps({k: v for k, v in (('types', types), ('statuses', statuses or []), ('session', session)) if v})
    links = rows(ctx.viewer, "select l.kind, l.id, l.page_id, l.capped, s.kind as pkind, s.part, s.block, s.written_at, s.note_id, n.page_id as note_page "
                             "from hoard_search_link_ids(%s::uuid[], %s::jsonb) l left join search_passages s on l.kind = 'passage' and s.id = l.id "
                             "left join page_notes n on n.id = s.note_id" % (lit('{' + target + '}'), lit(lf)))
    _, links = totals(links)
    places = []
    for x in links:
        home = x['page_id'] or x['note_page']
        if home == target:
            continue
        if x['kind'] == 'card':
            f = rows(ctx.viewer, "select source_part from page_links where source_page_id = %s and target_page_id = %s and source_part not in ('body', 'log') "
                                 "order by source_part limit 1" % (lit(x['page_id']), lit(target)))
            places.append(dict(tier=1, home=home, id=('card', x['id']), what=f[0]['source_part'] if f else 'a field', at=''))
        else:
            tier = 5 if x['part'] in ('note', 'log') else 2 if x['pkind'] == 'heading' else 3
            places.append(dict(tier=tier, home=home, id=x['id'], what=x['part'], at=x['written_at'] or ''))
    seen = {p['id'] for p in places}
    pf = json.dumps({'session': session} if session else {})
    for name in g['names']:
        nw = seq_words(name)
        if not nw or (len(nw) == 1 and is_small(nw[0])):
            continue
        qq = Query(name)
        got = rows(ctx.viewer, "select i.id, i.own, i.capped, s.page_id, s.part, s.kind, s.text, s.written_at, n.page_id as note_page "
                               "from hoard_search_passage_ids(%s::jsonb, %s::jsonb) i left join search_passages s on s.id = i.id "
                               "left join page_notes n on n.id = s.note_id" % (lit(json.dumps([{'forms': f} for f in qq.slots])), lit(pf)))
        _, got = totals(got)
        for x in got:
            home = x['page_id'] or x['note_page']
            if home == target or x['id'] in seen:
                continue
            ws = seq_words(x['text'])
            if any(ws[k:k + len(nw)] == nw for k in range(len(ws) - len(nw) + 1)):
                seen.add(x['id'])
                places.append(dict(tier=5 if x['part'] in ('note', 'log') else 2 if x['kind'] == 'heading' else 4,
                                   home=home, id=x['id'], what='plain', at=x['written_at'] or ''))
    info = ctx.pages([p['home'] for p in places])
    groups = {}
    for p in places:
        groups.setdefault(p['home'] if p['home'] in info else 'unreadable', []).append(p)

    def gkey(h):
        ps = groups[h]
        newest = max(p['at'] for p in ps)
        return (min(p['tier'] for p in ps), -ctx.near.get(h, 0), -ctx.imp.get(h, 0), [-ord(c) for c in newest],
                natural(info[h]['title']) if h in info else [(2, '')], h)
    out, m1 = [], 0
    for h in sorted(groups, key=gkey):
        t = min(p['tier'] for p in groups[h])
        if mode == 'box' and t == 1:
            m1 += 1
            if m1 > 2:
                continue
        best = next(p for p in groups[h] if p['tier'] == t)
        label = info[h]['title'] if h in info else 'On a page you cannot open now'
        out.append('%s (M%d%s)' % (label, t, ', ' + best['what'] if t == 1 else ''))
    return dict(rows=out, ids={p['id'] for p in places})


def retry(viewer, text, prefix, q, types, open_page, recent, statuses, chip, session, mode):
    """The retry of section 5.2, a request of its own with every filter kept, each of its tests
    asking only whether a row exists. One word is corrected first: each word of 4 letters or more that is not small,
    in order, tries its candidates of fewer typos first, then their page's order, at most 3. Else one word is dropped,
    never a small word or a word inside quotes, in D-447's order: the first word that matches nothing alone, else the
    first type word while another word is not one, else the word whose drop leaves a page every other word names, the
    last at a tie, else the last word, then the rest from last to first, at most 4 tries. A word that matches nothing
    alone but has a Did you mean row of its own counts as matching alone. The first try that leaves a row in one of the
    four groups wins, a Did you mean row not counting. When no try does, the first try, in the same order, that leaves
    a Did you mean row wins. The query keeps the rest of its text as typed, quotes included, and its answer is ranked
    as any other."""
    tested = {}
    tries = []

    def leaves(t, label):
        if t not in tested:
            tested[t] = leaves_row(viewer, prefix + t, statuses, chip, session)
            tries.append((t, label))
        return tested[t]

    def typo_only():
        for t, label in tries:
            r = search(viewer, prefix + t, open_page, recent, statuses, chip, session, mode, False)
            if r['dym']:
                return '%s: %s' % (label, brief(r))
        return None

    def answer(t):
        return brief(search(viewer, prefix + t, open_page, recent, statuses, chip, session, mode, False))

    spans = slot_spans(text)
    words = [sl[0] for sl in q.slots]
    filters = json.dumps({k: v for k, v in (('types', types), ('statuses', statuses or []), ('session', session)) if v})
    ctx = Ctx(viewer, open_page, recent)
    def corrections(w):
        got = rows(viewer, "select t.page_id, t.typo, s.facts from hoard_search_typo_ids(%s::text[], %s::jsonb) t "
                           "join search_cards s on s.id = t.id" % (lit('{' + w + '}'), lit(filters)))
        info = ctx.pages([c['page_id'] for c in got])
        best = {}
        for c in got:
            pid = c['page_id']
            if not c['typo'] or pid not in info:
                continue
            for n in (c['facts'] or {}).get('names', []):
                for nw in index_words(n['name']):
                    if typo_ok(w, nw):
                        k = (typo_dist(w, nw), -ctx.near.get(pid, 0), -ctx.imp.get(pid, 0), natural(n['name']), pid)
                        if nw not in best or k < best[nw]:
                            best[nw] = k
        return best

    for i, w in enumerate(words):
        if len(w) < 4 or q.small[i] or spans[i][2]:
            continue
        best = corrections(w)
        for nw in sorted(best, key=lambda x: best[x])[:3]:
            alt = put_word(text, spans[i], nw)
            if leaves(alt, 'Results for \u201c%s\u201d' % (prefix + alt)):
                return 'Results for \u201c%s\u201d: %s' % (prefix + alt, answer(alt))
    big = [i for i in range(len(words)) if not q.small[i] and not spans[i][2]]
    if not big:
        return typo_only()
    order = []
    for i in big:
        if not leaves_row(viewer, prefix + text[spans[i][0]:spans[i][1]], statuses, chip, session):
            if len(words[i]) >= 4 and corrections(words[i]):
                continue
            order.append(i)
            break
    typed = [i for i in big if words[i] in COLON_TYPES]
    if typed and any(i not in typed for i in big):
        order.append(typed[0])
    # A page every other word names: one lookup of the pages the words name.
    look = Ctx(viewer, None, None, rank=False)
    cand = read_cards(look, q, filters)
    names = {}
    for pid, e in cand.items():
        info = look.info[pid]
        names[pid] = {i for i in big if e['m'] >> i & 1 and word_kind(q.slots[i], e['cards'], info['title'], info['type'])[0]}
    left = [i for i in big if len(big) > 1 and any(all(j in ns for j in big if j != i) for ns in names.values())]
    if left:
        order.append(left[-1])
    order.append(big[-1])
    order += [i for i in reversed(big)]
    order = list(dict.fromkeys(order))[:4]
    word = lambda i: text[spans[i][0]:spans[i][1]]
    won = next((i for i in order if leaves(cut_word(text, spans[i]), 'Results without \u201c%s\u201d' % word(i))), None)
    if won is None:
        return typo_only()
    return 'Results without \u201c%s\u201d: %s' % (word(won), answer(cut_word(text, spans[won])))


def brief(r, n=int(__import__("os").environ.get("GOLD_N", "8"))):
    parts = []
    if r['pages']:
        parts.append('Pages: ' + ', '.join('%s (%s%s)' % (p['title'], p['tier'], ', ' + p['field'] if p.get('field') else '') for p in r['pages'][:n])
                     + (' +%d' % (len(r['pages']) - n) if len(r['pages']) > n else ''))
    if r['dym']:
        parts.append('Did you mean: ' + ', '.join(r['dym'][:n]))
    if r['sections']:
        parts.append('Sections: ' + ', '.join(r['sections'][:3]))
    if r['mentions']:
        parts.append('Mentioned in %s: %s' % (r['mentions_of'], ', '.join(r['mentions'][:n])) + (' +%d' % (len(r['mentions']) - n) if len(r['mentions']) > n else ''))
    if r['text']:
        parts.append('Text: ' + ', '.join(r['text'][:n]) + (' +%d' % (len(r['text']) - n) if len(r['text']) > n else '') + (' (capped)' if r['capped'] else '')
                     + (' (text on 20 of the pages named)' if r.get('cut') else ''))
    if r['note']:
        parts.append(r['note'])
    return '. '.join(parts) or 'nothing'


# ---------------------------------------------------------------- the golden rows (Appendix H)

V = {'Dana': (DANA, ''), 'Bree': (BREE, ''), 'Corin': (CORIN, ''), 'Vic': (VIC, ''), 'Dana as Bree': (DANA, BREE),
     'Dana as party': (DANA, 'party')}
ROWS = [
    ('Dana', 'ironworkers', {}), ('Dana', 'iron', {}), ('Dana', 'iron work', {}), ('Dana', 'workers', {}),
    ('Dana', 'ironwokers', {}), ('Dana', 'mira', {}), ('Bree', 'mira', {}), ('Bree', 'harbormaster', {}),
    ('Dana', 'vell mira', {}), ('Dana', 'aldric', {}), ('Dana', 'zyntharra', {}), ('Dana', "zyn'tharra", {}),
    ('Dana', 'Zyn\u2019tharra', {}), ('Dana', 'half orc', {}), ('Dana', 'halforc', {}), ('Dana', 'half-orc', {}),
    ('Dana', 'session 12', {}), ('Dana', 'the session room', {}), ('Dana', 'black dragon', {}), ('Bree', 'black dragon', {}),
    ('Bree', 'velkarr', {}), ('Dana', 'velkarr', {}), ('Bree', 'letter', {}), ('Corin', 'letter', {}), ('Vic', 'letter', {}),
    ('Dana', 'dead', {}), ('Bree', 'dead', {}), ('Dana', 'parties', {}), ('Dana', 'party', {}),
    ('Dana', '"docks riot"', {}), ('Bree', 'suspicions', {}), ('Dana', 'suspicions', {}), ('Dana as Bree', 'suspicions', {}),
    ('Bree', 'ironworkers', {}), ('Dana', 'npc mira', {}), ('Dana', 'strike', {}), ('Dana', 'bram', {'open': 'strike'}),
    ('Dana', 'harbormaster greets', {}), ('Bree', 'harbormaster greets', {}), ('Dana', 'mira greets', {}), ('Bree', 'mira greets', {}),
    ('Dana', '', {'recent': ['saltmere', 'oldnotes', 'ironworkers']}),
    # Fable's added queries, and the rows the round's rules call for
    ('Dana', 'the ironworkers', {}), ('Dana', 'dragons', {}), ('Dana', 'ambushed', {}), ('Dana', 'elves', {}),
    ('Dana', 'thieves', {}), ('Dana', 'goblins', {}), ('Dana', 'session 2', {}), ('Dana', 'session 1', {}),
    ('Dana', 'coalhand night shift', {}), ('Dana', 'saltmere docks', {}), ('Dana', 'wizard', {}), ('Dana', 'zyntara', {}),
    ('Dana', 'sir aldric', {}), ('Dana', 'ironwokers strike', {}), ('Dana', 'the', {}), ('Dana', 'will', {}), ('Dana', 'don', {}),
    ('Dana', '??', {}), ('Dana', 'bram session 12', {}), ('Dana', 'bram', {'open': 'link6'}), ('Dana', 'king lizard', {}),
    ('Dana', 'alice', {}), ('Dana', 'alive', {}), ('Bree', 'alive', {}), ('Dana', 'places: a gazetteer', {}), ('Dana', 'people: mira', {}),
    ('Dana', 'rumor', {}), ('Dana', 'half orc guards', {}), ('Dana', "mira's", {}), ('Bree', 'mira', {'open': 'harbormaster'}),
    ('Dana', 'harbor', {'statuses': ['dead']}), ('Bree', 'harbor', {'statuses': ['dead']}), ('Dana', 'iron', {'chip': 'item'}),
    ('Dana', 'lanterns', {}), ('Bree', 'lanterns', {}), ('Corin', 'lanterns', {}), ('Vic', 'lanterns', {}), ('Dana as Bree', 'lanterns', {}),
    ('Dana as party', 'lanterns', {}), ('Bree', 'guards sleep', {}), ('Bree', 'cult', {}), ('Dana', 'cult', {}),
    ('Dana', 'cache', {}), ('Bree', 'cache', {}), ('Bree', 'stash', {}), ('Corin', 'stash', {}), ('Dana', 'stash', {}),
    ('Dana', 'harbormaster', {}), ('Dana', 'docks', {}), ('Dana', 'sal', {}), ('Dana', 'gruuk', {}), ('Dana', 'brem', {}),
    # Round 2's rows
    ('Dana', 'bram coalhand', {}), ('Dana', 's', {}), ('Dana', 'an', {}), ('Dana', 'the s', {}), ('Dana', 'of', {}), ('Dana', 'in', {}),
    ('Bree', 'ali', {}), ('Dana', 'lo', {}), ('Dana', 'bram', {'recent': ['hollis']}), ('Dana as Bree', 'bram', {'recent': ['hollis']}),
    ('Dana', 'bram', {'session': 's12'}), ('Dana', 'barm', {}), ('Dana', 'gurk', {}), ('Dana', 'cladrea', {}), ('Dana', 'dung', {}),
    ('Bree', 'mria', {}), ('Dana', 'mria', {}), ('Dana', 'ironworkers', {'exact': True}), ('Dana', 'iron', {'exact': True}),
    ('Vic', 'iron', {'exact': True}), ('Dana', 'elspeth', {}), ('Dana', 'in saltmere the ironworkers hold all of the cranes there today', {}),
    ('Dana', 'hall of ironworkers', {}), ('Bree', 'joined strike', {}), ('Dana', 'elsbeth harbor watch', {}), ('Dana', 'harbormasters', {}),
    ('Dana', 'lanterns', {'session': 's12'}), ('Bree', 'lanterns', {'session': 's12'}), ('Bree', 'harbormaster', {'session': 's12'}),
    ('Dana', 'kestrel', {}), ('Bree', 'kestrel', {}), ('Dana', 'session lanterns', {}), ('Bree', 'session lanterns', {}),
    # Round 3's rows
    ('Dana', 'the session', {}), ('Dana', 'aldric sir', {}), ('Dana', 'dragon bram hollis', {}), ('Dana', 'monster gruk', {}),
    ('Dana', 'session item', {}), ('Dana', 'quest item', {}), ('Dana', 'session bram ambush', {}), ('Dana', 'ambush saltmere', {}),
    ('Dana', 'bram lanterns foggy', {}), ('Dana', 'npc list', {}), ('Dana', 'ter', {}), ('Dana', 'item iron key lost', {}),
    ('Dana', 'session 2 gruk', {}),
    # Round 4's rows: the two queries rows 7 and 42 name that the walk left out, a word inside a name with 4
    # letters, a Viewer's own page, mentions under a filter, a corrected word, a retried query's quotes, and the
    # leading article graded both ways.
    ('Dana', 'ironwok', {}), ('Dana', 'the docks', {}), ('Dana', 'work', {}), ('Vic', 'sketchbook', {}), ('Dana', 'sketchbook', {}),
    ('Dana', 'harbormaster greets', {'chip': 'place'}), ('Bree', 'harbormaster greets', {'chip': 'place'}),
    ('Dana', 'bram strike', {'session': 's12'}), ('Bree', 'bram strike', {'session': 's12'}), ('Dana', 'brem strike', {}),
    ('Dana', '"the ironworkers" ambush', {}), ('Dana', 'the session 1', {}),
    # Round 5's rows
    ('Dana', 'gruuk ambush', {}), ('Dana', 'npc ironworkers', {}),
    # Round 6's row: a typo beside a word found nowhere
    ('Dana', 'gruuk fight', {}),
]


def main():
    if '--no-load' not in sys.argv:
        load()
    only = [int(a) for a in sys.argv[1:] if a.isdigit()]
    for i, (who, text, opts) in enumerate(ROWS, 1):
        if only and i not in only:
            continue
        r = search(V[who], text, open_page=ID[opts['open']] if 'open' in opts else None,
                   recent=[ID[k] for k in opts['recent']] if 'recent' in opts else None,
                   statuses=opts.get('statuses'), chip=opts.get('chip'), session=ID[opts['session']] if 'session' in opts else None)
        out = brief(r)
        if opts.get('exact'):
            writer = who not in ('Vic',) and not V[who][1]
            out += '. exact: %s, create row: %s' % ('yes' if r['exact'] else 'no', 'shown' if writer and not r['exact'] else 'hidden')
        if len(tokens(text.replace('"', ' '))) > 10:
            out += '. "Only the first 10 words are searched."'
        print('%d | %s | %s%s | %s' % (i, who, text or '(empty)', ''.join(' [%s=%s]' % (k, v) for k, v in opts.items()), out), flush=True)


if __name__ == '__main__':
    main()
