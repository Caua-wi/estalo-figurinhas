import ffmpegPath from 'ffmpeg-static';
import ffprobe from 'ffprobe-static';

process.env.FFMPEG_PATH ||= ffmpegPath || 'ffmpeg';
process.env.FFPROBE_PATH ||= ffprobe.path;
