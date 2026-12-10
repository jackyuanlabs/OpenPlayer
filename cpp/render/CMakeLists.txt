# Engine-independent code shared by the executable and the unit tests.
add_library(openplayer_render_core STATIC
  src/SourceOptions.cpp
  src/ControlClient.cpp
  src/webrtc/WebRtcOutput.cpp
  src/webrtc/HttpClient.cpp
  src/webrtc/WhepClient.cpp)
target_include_directories(openplayer_render_core PUBLIC src)
target_link_libraries(openplayer_render_core PUBLIC openplayer_common LibDataChannel::LibDataChannel)

add_executable(OpenPlayerRender
  src/main.cpp
  src/Player.cpp
  src/gst/GstEngine.cpp
  src/ff/FfEngine.cpp
  src/ff/FfmpegLog.cpp
  src/ff/SrtAvio.cpp)
target_link_libraries(OpenPlayerRender PRIVATE
  openplayer_render_core
  SRT::srt
  GStreamer::GStreamer
  FFmpeg::avformat FFmpeg::avcodec FFmpeg::avutil FFmpeg::avfilter FFmpeg::swresample)

# Only the selected engine's DLLs get loaded: FFmpeg's are delay-loaded like GStreamer's
# (see cmake/GStreamer.cmake), so a GStreamer worker never maps them.
if(MSVC)
  foreach(dll ${FFMPEG_RUNTIME_FILES})
    if(dll MATCHES "swscale")
      continue()
    endif()
    get_filename_component(_name "${dll}" NAME)
    target_link_options(OpenPlayerRender PRIVATE "/DELAYLOAD:${_name}")
  endforeach()
endif()

openplayer_copy_ffmpeg_runtime(OpenPlayerRender)
openplayer_copy_gstreamer_runtime(OpenPlayerRender)
