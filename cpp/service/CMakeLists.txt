# OpenPlayerService.exe: Windows service host for OpenPlayerManager.exe.
add_executable(OpenPlayerService src/main.cpp)
target_link_libraries(OpenPlayerService PRIVATE openplayer_common advapi32)
target_compile_definitions(OpenPlayerService PRIVATE UNICODE _UNICODE WIN32_LEAN_AND_MEAN NOMINMAX)
