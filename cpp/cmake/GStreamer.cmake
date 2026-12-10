# Imports the GStreamer SDK copied by scripts/fetch-gstreamer.ps1 (third_party/gstreamer) as the
# GStreamer::GStreamer interface target, and provides openplayer_copy_gstreamer_runtime(<target>)
# to place the runtime (DLLs, plugins, scanner, TLS module) in a "gstreamer" folder next to an
# executable — the layout OpenPlayerRender and the installer use.
#
# The GStreamer DLLs are delay-loaded: a render worker running the FFmpeg engine never loads them,
# and the GStreamer worker can point the DLL search path at gstreamer\bin before the first call.

set(GSTREAMER_ROOT "${OPENPLAYER_ROOT}/third_party/gstreamer" CACHE PATH "GStreamer SDK (fetch-gstreamer.ps1 output)")

if(NOT EXISTS "${GSTREAMER_ROOT}/include/gstreamer-1.0/gst/gst.h")
  message(FATAL_ERROR "GStreamer not found in ${GSTREAMER_ROOT}. Run scripts/fetch-gstreamer.ps1 first.")
endif()

set(_gst_libs gstreamer-1.0 gstapp-1.0 gstvideo-1.0 glib-2.0 gobject-2.0)
set(_gst_dlls gstreamer-1.0-0.dll gstapp-1.0-0.dll gstvideo-1.0-0.dll glib-2.0-0.dll gobject-2.0-0.dll)

add_library(GStreamer::GStreamer INTERFACE IMPORTED GLOBAL)
set_target_properties(GStreamer::GStreamer PROPERTIES
  INTERFACE_INCLUDE_DIRECTORIES
    "${GSTREAMER_ROOT}/include/gstreamer-1.0;${GSTREAMER_ROOT}/include/glib-2.0;${GSTREAMER_ROOT}/lib/glib-2.0/include")
set(_gst_link "")
foreach(lib ${_gst_libs})
  list(APPEND _gst_link "${GSTREAMER_ROOT}/lib/${lib}.lib")
endforeach()
target_link_libraries(GStreamer::GStreamer INTERFACE ${_gst_link} delayimp.lib)
foreach(dll ${_gst_dlls})
  target_link_options(GStreamer::GStreamer INTERFACE "/DELAYLOAD:${dll}")
endforeach()

function(openplayer_copy_gstreamer_runtime target)
  add_custom_command(TARGET ${target} POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E copy_directory_if_different "${GSTREAMER_ROOT}/runtime" "$<TARGET_FILE_DIR:${target}>/gstreamer"
    COMMENT "Copying the GStreamer runtime next to ${target}")
endfunction()
