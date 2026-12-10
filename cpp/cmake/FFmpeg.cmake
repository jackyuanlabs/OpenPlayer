# Imports the vendored ffmpeg build (scripts/build-ffmpeg.ps1 -> third_party/ffmpeg/install)
# as FFmpeg::<lib> targets, and provides openplayer_copy_ffmpeg_runtime(<target>) to copy the
# DLLs next to an executable.

set(FFMPEG_ROOT "${OPENPLAYER_ROOT}/third_party/ffmpeg/install" CACHE PATH "ffmpeg install prefix")

if(NOT EXISTS "${FFMPEG_ROOT}/include/libavformat/avformat.h")
  message(FATAL_ERROR
    "ffmpeg not found in ${FFMPEG_ROOT}. Build it first: scripts/build-ffmpeg.ps1")
endif()

set(FFMPEG_RUNTIME_FILES "")
foreach(lib avformat avcodec avutil avfilter swresample swscale)
  add_library(FFmpeg::${lib} SHARED IMPORTED GLOBAL)
  set_target_properties(FFmpeg::${lib} PROPERTIES
    INTERFACE_INCLUDE_DIRECTORIES "${FFMPEG_ROOT}/include")
  if(WIN32)
    # MSVC build: runtime bin/<name>-<major>.dll; ffmpeg's install puts the import library
    # <name>.lib in bin/ (older versions used lib/).
    file(GLOB _dll "${FFMPEG_ROOT}/bin/${lib}-*.dll")
    if(NOT _dll)
      message(FATAL_ERROR "Missing ${lib}-*.dll in ${FFMPEG_ROOT}/bin")
    endif()
    list(GET _dll 0 _dll)
    find_file(_implib_${lib} NAMES ${lib}.lib PATHS "${FFMPEG_ROOT}/lib" "${FFMPEG_ROOT}/bin" NO_DEFAULT_PATH NO_CACHE)
    if(NOT _implib_${lib})
      message(FATAL_ERROR "Missing import library ${lib}.lib in ${FFMPEG_ROOT}/lib or bin")
    endif()
    set_target_properties(FFmpeg::${lib} PROPERTIES
      IMPORTED_IMPLIB "${_implib_${lib}}"
      IMPORTED_LOCATION "${_dll}")
    list(APPEND FFMPEG_RUNTIME_FILES "${_dll}")
  else()
    set_target_properties(FFmpeg::${lib} PROPERTIES
      IMPORTED_LOCATION "${FFMPEG_ROOT}/lib/lib${lib}.so")
  endif()
endforeach()

function(openplayer_copy_ffmpeg_runtime target)
  if(WIN32)
    add_custom_command(TARGET ${target} POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E copy_if_different ${FFMPEG_RUNTIME_FILES} $<TARGET_FILE_DIR:${target}>
      COMMENT "Copying ffmpeg DLLs next to ${target}")
  endif()
endfunction()
