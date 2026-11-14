"""Read-only codec inventory of unique video paths registered in the local library."""
import argparse
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
from pathlib import Path
import time

import av

EXTENSIONS = {'.mkv','.mp4','.avi','.m2ts','.ts','.mov','.wmv','.webm','.flv','.mpg','.mpeg','.m4v'}


def codec_name(decoder):
    return {'libdav1d':'av1','libaom-av1':'av1','libvpx-vp9':'vp9','libvpx':'vp8'}.get(decoder,decoder)


def registered_paths(database):
    documents = {}
    for line in Path(database).read_text('utf-8').splitlines():
        try:
            document = json.loads(line)
        except ValueError:
            continue
        key = document.get('_id')
        if not key:
            continue
        if document.get('$$deleted'):
            documents.pop(key, None)
        elif 'data' in document:
            documents[key] = document['data']
    paths, works = {}, 0
    for key, work in documents.items():
        if not key.startswith('WorkSaveNo') or not isinstance(work,dict) or work.get('ExistCondition') != 'Exist':
            continue
        works += 1
        binding = work.get('RenameBinding') or {}
        rows = list(binding.get('files') or []) + list(binding.get('resources') or [])
        for kind in ['EPDetails','SPDetails']:
            for slot in (work.get(kind) or {}).values():
                if not isinstance(slot,dict):
                    continue
                rows += list(slot.get('Versions') or [])
                file = slot.get('AbsolutePath')
                if not file and slot.get('URL') and work.get('URL'):
                    file = str(Path(work['URL'])/slot['URL'])
                if file:
                    rows.append({'path':file})
        for row in rows:
            file = row.get('path') if isinstance(row,dict) else None
            if not isinstance(file,str) or not os.path.isabs(file) or Path(file).suffix.lower() not in EXTENSIONS:
                continue
            normalized = os.path.normcase(os.path.abspath(file))
            paths.setdefault(normalized,file)
    return works, list(paths.values())


def probe(file):
    row = dict(path=file)
    try:
        stat = Path(file).stat()
        if not stat.st_size:
            return row|{'status':'empty','size':0}
        with av.open(file) as container:
            if not container.streams.video:
                return row|{'status':'no_video','size':stat.st_size}
            stream = container.streams.video[0]
            codec = stream.codec_context
            return row|dict(status='ok',size=stat.st_size,device=stat.st_dev,inode=stat.st_ino,codec=codec_name(codec.name),decoder=codec.name,
                            profile=codec.profile,pixel_format=codec.format.name if codec.format else 'unknown',
                            width=stream.width,height=stream.height,
                            duration_seconds=float(container.duration/1e6) if container.duration else None)
    except FileNotFoundError:
        return row|{'status':'missing'}
    except Exception as error:
        return row|{'status':'error','error':str(error)[:300]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--database',required=True)
    parser.add_argument('--output',required=True)
    parser.add_argument('--jobs',type=int,default=4)
    args = parser.parse_args()
    output = Path(args.output)
    output.mkdir(parents=True,exist_ok=True)
    works, paths = registered_paths(args.database)
    print(json.dumps({'works':works,'registered_unique_video_paths':len(paths)}),flush=True)
    started=time.perf_counter()
    rows=[]
    with (output/'files.jsonl').open('w',encoding='utf-8') as log:
        with ThreadPoolExecutor(max_workers=args.jobs) as executor:
            pending=[executor.submit(probe,file) for file in paths]
            for future in as_completed(pending):
                row=future.result();rows.append(row);log.write(json.dumps(row,ensure_ascii=False)+'\n');log.flush()
                if len(rows)%100==0:
                    print(json.dumps({'probed':len(rows),'total':len(paths),'seconds':round(time.perf_counter()-started,1)}),flush=True)
    unique=[];seen=set()
    for row in rows:
        if row['status']!='ok':
            continue
        identity=(row['device'],row['inode']) if row.get('inode') else os.path.normcase(row['path'])
        if identity not in seen:
            seen.add(identity);unique.append(row)
    counts=Counter(row['codec'] for row in unique)
    bytes_by_codec=defaultdict(int)
    formats=Counter()
    status=Counter(row['status'] for row in rows)
    for row in unique:
        bytes_by_codec[row['codec']]+=row['size'];formats[(row['codec'],row['pixel_format'])]+=1
    total=sum(counts.values());total_bytes=sum(bytes_by_codec.values())
    summary=dict(works=works,registered_paths=len(paths),readable_videos=total,status=dict(status),
                 readable_paths=status['ok'],duplicate_aliases=status['ok']-total,
                 total_bytes=total_bytes,seconds=time.perf_counter()-started,
                 codecs=[dict(codec=codec,files=count,files_percent=count/total*100,
                              bytes=bytes_by_codec[codec],bytes_percent=bytes_by_codec[codec]/total_bytes*100)
                         for codec,count in counts.most_common()],
                 pixel_formats=[dict(codec=codec,pixel_format=fmt,files=count) for (codec,fmt),count in formats.most_common()])
    (output/'summary.json').write_text(json.dumps(summary,ensure_ascii=False,indent=2),'utf-8')
    print(json.dumps(summary,ensure_ascii=False),flush=True)


if __name__=='__main__':
    main()
