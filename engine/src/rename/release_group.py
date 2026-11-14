"""Release-group evidence without mistaking encoding tags for group names."""
import re

from .release_parser import TECH, EXPLICIT, content_marker, CREDITLESS
from .utils import VIDEO_SUFFIX


# Keep release names here, separate from codec tags and ordinary title words.
COMMON_GROUPS = (
    'AI-Raws', 'Ohys-Raws', 'Leopard-Raws', 'ReinForce', 'Moozzi2',
    'VCB-Studio', 'VCB-S', 'ANK-Raws', 'Beatrice-Raws', 'UCCUSS', 'philosophy-raws',
    'LoliHouse', 'Kamigami', 'mawen1250', '7\u00b3ACG', '7sACG',
    'SweetSub', 'XKsub', 'ANi', 'Airota', 'Lilith-Raws', 'Nekomoe kissaten',
    'Doki', 'Commie', 'SubsPlease', 'Erai-raws', 'HorribleSubs', 'Judas',
    '\u55b5\u840c\u5976\u8336\u5c4b', '\u685c\u90fd\u5b57\u5e55\u7ec4', '\u6a31\u90fd\u5b57\u5e55\u7ec4', '\u52a8\u6f2b\u56fd\u5b57\u5e55\u7ec4', '\u52d5\u6f2b\u570b\u5b57\u5e55\u7d44',
    '\u6781\u5f71\u5b57\u5e55\u793e', '\u6975\u5f71\u5b57\u5e55\u793e', '\u534e\u76df\u5b57\u5e55\u793e', '\u83ef\u76df\u5b57\u5e55\u793e', '\u6f84\u7a7a\u5b66\u56ed', '\u6f84\u7a7a\u5b78\u5712',
    '\u8bf8\u795e\u5b57\u5e55\u7ec4', '\u8af8\u795e\u5b57\u5e55\u7d44', '\u94f6\u8272\u5b50\u5f39\u5b57\u5e55\u7ec4', '\u55b5\u840cProduction',
)


def _group_key(value):
    return re.sub(r'[\s._-]+', '', value).casefold()


_COMMON_GROUP_KEYS = {_group_key(value) for value in COMMON_GROUPS}
_GROUP_BLOCK = re.compile(r'\[([^\[\]]+)\]|\u3010([^\u3010\u3011]+)\u3011|\(([^()]+)\)')
# Short labels such as ANi are ambiguous without brackets.
_BARE_GROUP_ALIASES = ['[\\s._-]*'.join(re.escape(part) for part in re.split(r'[\s._-]+', group))
                       for group in COMMON_GROUPS if len(_group_key(group)) >= 4]
_BARE_GROUP = '(?:' + '|'.join(sorted(_BARE_GROUP_ALIASES, key=len, reverse=True)) + ')'
_BARE_LABEL = _BARE_GROUP + r'(?:\s*[&\uff06+\u00d7]\s*' + _BARE_GROUP + r')*'
_GROUP_PREFIX = re.compile(r'^\s*' + _BARE_LABEL + r'(?:[\s._-]+|$)', re.I)
_GROUP_SUFFIX = re.compile(r'(?:^|[\s._-]+)' + _BARE_LABEL + r'\s*$', re.I)


def is_known_group(value):
    parts = re.split(r'[&\uff06+\u00d7]', value)
    return all(_group_key(part) in _COMMON_GROUP_KEYS or bool(re.fullmatch(
        r'[\w.]+[-_]Raws', part.strip(), re.I)) for part in parts)


def strip_release_groups(name):
    """Remove group metadata from automatic queries, preserving title words.

    Bracketed labels must be whole group names (including collaborations).
    Bare names are stripped only at release boundaries, never inside a title.
    """
    name = _GROUP_BLOCK.sub(
        lambda match: ' ' if is_known_group(next(v for v in match.groups() if v is not None)) else match[0], name)
    while True:
        cleaned = _GROUP_SUFFIX.sub('', _GROUP_PREFIX.sub('', name)).strip()
        if cleaned == name:
            return cleaned
        name = cleaned


def technical_group(value):
    return bool(TECH.search(value) or re.search(r'(?i)(?<![a-z])blu[- ]?ray(?![a-z])', value))


def valid_group(value):
    return bool(value and not technical_group(value)
                and not re.fullmatch(r'(?i)\d+(?:\.\d+)?(?:v\d+)?|[0-9a-f]{8}|SP|Special|NCOP|NCED|OP|ED|PV|OVA|OAD|Menu', value)
                and not EXPLICIT.search(value) and not content_marker('[' + value + ']')
                and not CREDITLESS.search(value))


def release_group(name):
    # Folder names can contain dots: only remove recognized video extensions.
    for extension in VIDEO_SUFFIX:
        if name.lower().endswith(extension.lower()):
            name = name[:-len(extension)]
            break
    leading = re.match(r'^\s*(?:\[([^\]]+)\]|【([^】]+)】)', name)
    if leading:
        value = next(v for v in leading.groups() if v is not None).strip()
        if valid_group(value) and name[leading.end():].strip():
            return value
    # Trailing bracket signer after release metadata, including Unicode names.
    # Keep plain title suffixes ambiguous unless technical release evidence exists.
    bracket = re.search(r'(?:\[([^\[\]]+)\]|【([^【】]+)】)\s*$', name)
    if bracket and technical_group(name[:bracket.start()]):
        value = next(v for v in bracket.groups() if v is not None).strip()
        if re.fullmatch(r'[\w][\w.&+\-]*', value) and valid_group(value):
            return value
    # A trailing single-token signer after technical metadata is release
    # evidence; a plain "Title - Subtitle" alone is not.
    trailing = re.search(r'\s+-\s+([\w][\w.&+\-]*)\s*$', name)
    if trailing and technical_group(name[:trailing.start()]):
        value = trailing.group(1)
        if valid_group(value):
            return value
    return ''
