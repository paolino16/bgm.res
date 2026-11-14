"""Isolated GPU resize experiments. Does not patch CadensView or open user projects."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import time

import numpy as np
from t0.media import FrameIndex

FILTERS = {
    'ffmpeg_cpu': ('', 'scale=48:27:flags=bilinear,format=rgb24'),
    'cuda_bilinear': ('cuda', 'scale_cuda=48:27:interp_algo=bilinear:format=yuv420p10le,hwdownload,format=yuv420p10le,format=rgb24'),
    'cuda_bicubic': ('cuda', 'scale_cuda=48:27:interp_algo=bicubic:format=yuv420p10le,hwdownload,format=yuv420p10le,format=rgb24'),
    'cuda_lanczos': ('cuda', 'scale_cuda=48:27:interp_algo=lanczos:format=yuv420p10le,hwdownload,format=yuv420p10le,format=rgb24'),
    'd3d11_bgra': ('d3d11', 'scale_d3d11=96:54:format=bgra,hwdownload,format=bgra,scale=48:27:flags=bilinear,format=rgb24'),
    'd3d11_p010': ('d3d11', 'scale_d3d11=96:54:format=p010le,hwdownload,format=p010le,scale=48:27:flags=bilinear,format=rgb24'),
    'cuda_pyramid': ('cuda', 'scale_cuda=960:540:interp_algo=bilinear,scale_cuda=480:270:interp_algo=bilinear,scale_cuda=240:135:interp_algo=bilinear,scale_cuda=120:68:interp_algo=bilinear,scale_cuda=60:34:interp_algo=bilinear,scale_cuda=48:27:interp_algo=bilinear:format=yuv420p10le,hwdownload,format=yuv420p10le,format=rgb24'),
    'cuda_96': ('cuda', 'scale_cuda=96:54:interp_algo=bilinear:format=yuv420p10le,hwdownload,format=yuv420p10le,scale=48:27:flags=bilinear,format=rgb24'),
    'cuda_pyramid96': ('cuda', 'scale_cuda=960:540:interp_algo=bilinear,scale_cuda=480:270:interp_algo=bilinear,scale_cuda=256:144:interp_algo=bilinear,scale_cuda=128:72:interp_algo=bilinear,scale_cuda=96:54:interp_algo=bilinear:format=yuv420p10le,hwdownload,format=yuv420p10le,scale=48:27:flags=bilinear,format=rgb24'),
    'cuda_lanczos96': ('cuda', 'scale_cuda=960:540:interp_algo=lanczos,scale_cuda=480:270:interp_algo=lanczos,scale_cuda=256:144:interp_algo=lanczos,scale_cuda=128:72:interp_algo=lanczos,scale_cuda=96:54:interp_algo=lanczos:format=yuv420p10le,hwdownload,format=yuv420p10le,scale=48:27:flags=bilinear,format=rgb24'),
    'cuda_lanczos96_highprecision': ('cuda', 'scale_cuda=960:540:interp_algo=lanczos:format=yuv420p10le,scale_cuda=480:270:interp_algo=lanczos,scale_cuda=256:144:interp_algo=lanczos,scale_cuda=128:72:interp_algo=lanczos,scale_cuda=96:54:interp_algo=lanczos:format=yuv420p10le,hwdownload,format=yuv420p10le,scale=48:27:flags=bilinear,format=rgb24'),
}
FRAME_BYTES = 48*27*3


def ffmpeg_command(args, index, name, count, destination, show_info=False):
    hardware, filters = FILTERS[name]
    pixel_format = index.metadata.get('pixel_format')
    if hardware:
        if pixel_format not in ('yuv420p','yuv420p10le'):
            raise ValueError('This experiment only supports 8/10-bit 4:2:0 input')
        if pixel_format == 'yuv420p' and name != 'cuda_lanczos96_highprecision':
            filters = filters.replace('yuv420p10le', 'yuv420p')
    command = [args.ffmpeg, '-hide_banner', '-nostdin', '-y', '-loglevel', 'info' if show_info else 'error']
    if hardware:
        command += ['-hwaccel', 'd3d11va' if hardware == 'd3d11' else hardware,
                    '-hwaccel_output_format', hardware]
    else:
        command += ['-threads', '24']
    if show_info:
        filters += ',showinfo=checksum=0'
    return command+['-copyts', '-i', index.path, '-map', '0:v:0', '-an', '-sn', '-dn',
                    '-vf', filters, '-frames:v', str(count),
                    '-fps_mode', 'passthrough', '-c:v', 'rawvideo', '-threads:v', '1',
                    '-pix_fmt', 'rgb24', '-f', 'rawvideo', str(destination)]


def capture(args, index, name, count):
    target = Path(args.output)
    target.mkdir(parents=True, exist_ok=True)
    raw = target/(name+'.rgb')
    started = time.perf_counter()
    if name == 'pyav_cpu':
        from shotlab.detection.core import FrameSource
        source = FrameSource(index)
        with raw.open('wb') as output:
            for number, pixels in source.frames(0, count, 48, 27):
                output.write(pixels.tobytes())
        result = dict(name=name, seconds=time.perf_counter()-started, frames=count,
                      timestamps_exact=True, decode_seconds=source.decode_seconds,
                      resize_seconds=source.resize_seconds)
    else:
        command = ffmpeg_command(args, index, name, count, raw, show_info=True)
        log = target/(name+'.log')
        with log.open('wb') as stderr:
            process = subprocess.run(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=stderr, timeout=300, creationflags=0x08000000 if sys.platform=='win32' else 0)
        seconds = time.perf_counter()-started
        text = log.read_text('utf-8', errors='replace')
        if process.returncode:
            return dict(name=name, error=text[-2500:], returncode=process.returncode)
        timestamps = [(int(n), int(pts)) for n, pts in re.findall(r'n:\s*(\d+)\s+pts:\s*(-?\d+)', text)][:count]
        exact = timestamps == list(enumerate(index.pts[:count]))
        if not exact:
            raise ValueError(f'{name}: timestamp/frame-order mismatch')
        result = dict(name=name, seconds=seconds, frames=count, timestamps_exact=exact)
        details = re.findall(r'n:\s*(\d+)\s+pts:\s*(-?\d+).*?duration:\s*(\d+).*?iskey:(\d+)', text)[:count]
        result['durations_exact'] = [int(row[2]) for row in details] == index.durations[:count]
        result['keyframes_exact'] = [int(row[0]) for row in details if row[3]=='1'] == [key for key in index.keys if key<count]
    if raw.stat().st_size != count*FRAME_BYTES:
        raise ValueError(f'{name}: unexpected output size {raw.stat().st_size}')
    pixels = np.memmap(raw, dtype=np.uint8, mode='r', shape=(count, 27, 48, 3))
    result['pixels_sha256'] = hashlib.sha256(pixels).hexdigest()
    baseline = target/'pyav_cpu.rgb'
    if name != 'pyav_cpu' and baseline.exists() and baseline.stat().st_size == raw.stat().st_size:
        reference = np.memmap(baseline, dtype=np.uint8, mode='r', shape=pixels.shape)
        absolute = np.abs(pixels.astype(np.int16)-reference.astype(np.int16))
        result.update(mae=float(absolute.mean()), max_abs=int(absolute.max()),
                      differing_values_percent=float(np.count_nonzero(absolute)/absolute.size*100),
                      rmse=float(np.sqrt(np.mean(absolute.astype(np.float32)**2))))
    return result


def detect(args, index, name, count):
    from shotlab.detection.core import FrameSource, run
    from shotlab.detection.onnx import OnnxDetector
    pixels = None
    if not args.stream:
        raw = Path(args.output)/(name+'.rgb')
        pixels = np.memmap(raw, dtype=np.uint8, mode='r', shape=(count, 27, 48, 3))
    original = FrameSource.frames

    def precomputed(source, start, end, width, height, format='rgb24'):
        assert (width, height, format) == (48, 27, 'rgb24')
        for number in range(start, end):
            source.check_cancelled()
            source.frames_read += 1
            yield number, pixels[number]

    def streaming(source, start, end, width, height, format='rgb24'):
        assert start == 0 and end == count and (width,height,format)==(48,27,'rgb24')
        log = Path(args.output)/(name+'-stream.log')
        with log.open('wb') as stderr:
            process = subprocess.Popen(ffmpeg_command(args,index,name,count,'pipe:1'),
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=stderr,
                                       bufsize=1024*1024, creationflags=0x08000000 if sys.platform=='win32' else 0)
            try:
                for number in range(count):
                    source.check_cancelled()
                    began = time.perf_counter()
                    data = process.stdout.read(FRAME_BYTES)
                    source.decode_seconds += time.perf_counter()-began
                    if len(data) != FRAME_BYTES:
                        raise ValueError(f'{name}: unexpected EOF at frame {number}')
                    source.frames_read += 1
                    yield number, np.frombuffer(data,dtype=np.uint8).reshape(27,48,3)
                if process.stdout.read(1):
                    raise ValueError('Unexpected extra video frame data')
                if process.wait(timeout=30):
                    raise RuntimeError(log.read_text('utf-8',errors='replace')[-2000:])
            finally:
                process.stdout.close()
                if process.poll() is None:
                    process.kill()
                process.wait(timeout=10)
    if args.stream:
        if name != 'pyav_cpu':
            FrameSource.frames = streaming
    else:
        FrameSource.frames = precomputed
    try:
        detector = OnnxDetector(Path(sys.executable).parent/'models/transnet-split.onnx', device='dml')
        result = run(index, detector, end=count)
        record = dict(name=name, inference_seconds=result.timing['detection_wall_seconds'],
                      streaming=args.stream, timing=result.timing,
                      boundaries=[boundary.frame for boundary in result.boundaries],
                      scores_sha256={key:hashlib.sha256(value).hexdigest() for key,value in result.scores.items()})
        stem = name+('-stream' if args.stream else '')
        np.savez(Path(args.output)/(stem+'-scores.npz'), **result.scores)
        Path(args.output, stem+'-detection.json').write_text(json.dumps(record, indent=2), 'utf-8')
        return {key:value for key,value in record.items() if key not in ('boundaries', 'scores_sha256')}|{'shots':len(record['boundaries'])+1}
    finally:
        FrameSource.frames = original


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--index', required=True)
    parser.add_argument('--ffmpeg', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--frames', type=int, default=4000)
    parser.add_argument('--methods', nargs='+', default=['pyav_cpu']+list(FILTERS))
    parser.add_argument('--detect', action='store_true')
    parser.add_argument('--stream', action='store_true')
    args = parser.parse_args()
    index = FrameIndex.load(args.index)
    count = min(args.frames, len(index.pts)) if args.frames else len(index.pts)
    if args.detect and count != len(index.pts):
        raise ValueError('Inference comparisons require all frames for endpoint padding')
    for name in args.methods:
        result = detect(args,index,name,count) if args.detect else capture(args,index,name,count)
        print(json.dumps(result), flush=True)
        with Path(args.output, ('stream.jsonl' if args.stream else 'inference.jsonl') if args.detect else 'capture.jsonl').open('a',encoding='utf-8') as output:
            output.write(json.dumps(result)+'\n')


if __name__ == '__main__':
    main()
