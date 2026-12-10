cmake_minimum_required(VERSION 3.25)

project(OpenPlayer VERSION 0.1.0 LANGUAGES C CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(OPENPLAYER_BUILD_TESTS "Build unit tests" ON)

set(OPENPLAYER_ROOT "${CMAKE_CURRENT_SOURCE_DIR}/..")
set(OPENPLAYER_PROTO_DIR "${OPENPLAYER_ROOT}/proto")

if(MSVC)
  add_compile_options(/W4 /permissive- /utf-8 /Zc:__cplusplus /MP)
  add_compile_definitions(_WIN32_WINNT=0x0A00 NOMINMAX WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS)
else()
  add_compile_options(-Wall -Wextra)
endif()

# One folder per configuration holds every executable plus the copied runtime DLLs.
set(CMAKE_RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")

find_package(Protobuf CONFIG REQUIRED)
find_package(gRPC CONFIG REQUIRED)
find_package(spdlog CONFIG REQUIRED)
find_package(LibDataChannel CONFIG REQUIRED)
find_package(Opus CONFIG REQUIRED)

# libsrt has no CMake package in vcpkg; it is a static library (+ ws2_32).
set(_vcpkg_prefix "${VCPKG_INSTALLED_DIR}/${VCPKG_TARGET_TRIPLET}")
find_path(SRT_INCLUDE_DIR srt/srt.h PATHS "${_vcpkg_prefix}/include" NO_DEFAULT_PATH REQUIRED)
find_library(SRT_LIBRARY_RELEASE NAMES srt PATHS "${_vcpkg_prefix}/lib" NO_DEFAULT_PATH REQUIRED)
find_library(SRT_LIBRARY_DEBUG NAMES srt PATHS "${_vcpkg_prefix}/debug/lib" NO_DEFAULT_PATH)
add_library(SRT::srt STATIC IMPORTED GLOBAL)
set_target_properties(SRT::srt PROPERTIES
  IMPORTED_CONFIGURATIONS "RELEASE;DEBUG"
  IMPORTED_LOCATION_RELEASE "${SRT_LIBRARY_RELEASE}"
  IMPORTED_LOCATION_DEBUG "${SRT_LIBRARY_DEBUG}"
  MAP_IMPORTED_CONFIG_RELWITHDEBINFO RELEASE
  MAP_IMPORTED_CONFIG_MINSIZEREL RELEASE
  INTERFACE_INCLUDE_DIRECTORIES "${SRT_INCLUDE_DIR}"
  INTERFACE_LINK_LIBRARIES "ws2_32")

include(cmake/FFmpeg.cmake)
include(cmake/GStreamer.cmake)

add_subdirectory(common)
add_subdirectory(render)
if(WIN32)
  add_subdirectory(service)
endif()

if(OPENPLAYER_BUILD_TESTS)
  enable_testing()
  find_package(GTest CONFIG REQUIRED)
  add_subdirectory(tests)
endif()
