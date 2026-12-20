cmake_minimum_required(VERSION 3.20)
project(GraffitiRenderer VERSION 2.0.0 LANGUAGES CXX)

include(CTest)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

# Core Renderer
add_executable(GraffitiRenderer WIN32 
    src/core/main.cpp
    src/core/PluginLoader.cpp
    src/power/PowerManager.cpp
    src/quality/QualityManager.cpp
    src/ipc/IPCServer.cpp
)

target_link_libraries(GraffitiRenderer
    PRIVATE
    user32
    d3d11
    dxgi
    dwmapi
)

if(BUILD_TESTING)
    add_executable(NativeLifecycleTests
        tests/NativeLifecycleTests.cpp
        src/power/PowerManager.cpp
        src/ipc/IPCServer.cpp
    )
    target_link_libraries(NativeLifecycleTests PRIVATE user32 gdi32 dwmapi dxgi)
    add_test(NAME NativeLifecycleTests COMMAND NativeLifecycleTests)
    set_tests_properties(NativeLifecycleTests PROPERTIES TIMEOUT 15)
endif()

# SolidColorTest Plugin (Temporarily disabled)
# add_library(SolidColorTest SHARED src/plugins/SolidColorTest/SolidColorTest.cpp)
# target_link_libraries(SolidColorTest PRIVATE d3d11 dxgi)
# set_target_properties(SolidColorTest PROPERTIES
#     PREFIX ""
#     LIBRARY_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/plugins"
#     RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/plugins"
# )

# Cursor Reveal Plugin
add_library(CursorReveal SHARED 
    src/plugins/cursor_reveal/CursorRevealPlugin.cpp
    src/plugins/cursor_reveal/WICLoader.cpp
)
target_link_libraries(CursorReveal PRIVATE d3d11 dxgi)
set_target_properties(CursorReveal PROPERTIES
    PREFIX ""
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)

# Compile HLSL Shaders
set(SHADERS
    FullscreenVS.hlsl
    CompositePS.hlsl
    BrushPS.hlsl
    FadePS.hlsl
)

foreach(SHADER ${SHADERS})
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()

    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET CursorReveal POST_BUILD
        COMMAND fxc.exe /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:CursorReveal>/CR_${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/cursor_reveal/Shaders/${SHADER}"
        COMMENT "Compiling ${SHADER}"
    )
endforeach()

# Depth Parallax Plugin
add_library(DepthParallax SHARED 
    src/plugins/depth_parallax/DepthParallaxPlugin.cpp
    src/plugins/cursor_reveal/WICLoader.cpp
)
target_link_libraries(DepthParallax PRIVATE d3d11 dxgi)
set_target_properties(DepthParallax PROPERTIES
    PREFIX ""
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)

# Compile HLSL Shaders for DepthParallax
set(DP_SHADERS
    FullscreenVS.hlsl
    DepthParallaxPS.hlsl
)

foreach(SHADER ${DP_SHADERS})
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()

    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET DepthParallax POST_BUILD
        COMMAND fxc.exe /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:DepthParallax>/DP_${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/depth_parallax/Shaders/${SHADER}"
        COMMENT "Compiling DepthParallax ${SHADER}"
    )
endforeach()# Gravity Lens Plugin
add_library(GravityLens SHARED 
    src/plugins/gravity_lens/GravityLensPlugin.cpp
    src/plugins/cursor_reveal/WICLoader.cpp
)
target_link_libraries(GravityLens PRIVATE d3d11 dxgi)
set_target_properties(GravityLens PROPERTIES
    PREFIX ""
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)

# Compile HLSL Shaders for GravityLens
set(GL_SHADERS
    FullscreenVS.hlsl
    SimPS.hlsl
    CompositePS.hlsl
)

foreach(SHADER ${GL_SHADERS})
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()

    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET GravityLens POST_BUILD
        COMMAND fxc.exe /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:GravityLens>/GL_${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/gravity_lens/Shaders/${SHADER}"
        COMMENT "Compiling GravityLens ${SHADER}"
    )
endforeach()

# Gravity Lens Transparent Plugin
add_library(GravityLensTransparent SHARED 
    src/plugins/gravity_lens_transparent/GravityLensTransparentPlugin.cpp
    src/plugins/cursor_reveal/WICLoader.cpp
)
target_link_libraries(GravityLensTransparent PRIVATE d3d11 dxgi)
set_target_properties(GravityLensTransparent PROPERTIES
    PREFIX ""
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)

# Compile HLSL Shaders for GravityLensTransparent
set(GLT_SHADERS
    FullscreenVS.hlsl
    SimPS.hlsl
    CompositePS.hlsl
)

foreach(SHADER ${GLT_SHADERS})
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()

    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET GravityLensTransparent POST_BUILD
        COMMAND fxc.exe /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:GravityLensTransparent>/GLT_${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/gravity_lens_transparent/Shaders/${SHADER}"
        COMMENT "Compiling GravityLensTransparent ${SHADER}"
    )
endforeach()

# Stone Press V2 Plugin
add_library(StonePressV2 SHARED 
    src/plugins/stone_press_v2/StonePressV2Plugin.cpp
    src/plugins/cursor_reveal/WICLoader.cpp
)
target_link_libraries(StonePressV2 PRIVATE d3d11 dxgi)
set_target_properties(StonePressV2 PROPERTIES
    PREFIX ""
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)

# Compile HLSL Shaders for StonePressV2
set(SP2_SHADERS
    SP2_FullscreenVS.hlsl
    SP2_CompositePS.hlsl
)

foreach(SHADER ${SP2_SHADERS})
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()

    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET StonePressV2 POST_BUILD
        COMMAND fxc.exe /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:StonePressV2>/${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/stone_press_v2/Shaders/${SHADER}"
        COMMENT "Compiling StonePressV2 ${SHADER}"
    )
endforeach()

# Brick Outline Plugin
add_library(BrickOutline SHARED 
    src/plugins/brick_outline/BrickOutlinePlugin.cpp
    src/plugins/cursor_reveal/WICLoader.cpp
)
target_link_libraries(BrickOutline PRIVATE d3d11 dxgi)
set_target_properties(BrickOutline PROPERTIES
    PREFIX ""
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)

# Compile HLSL Shaders for BrickOutline
set(BO_SHADERS
    BO_FullscreenVS.hlsl
    BO_CompositePS.hlsl
)

foreach(SHADER ${BO_SHADERS})
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()

    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET BrickOutline POST_BUILD
        COMMAND fxc.exe /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:BrickOutline>/${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/brick_outline/Shaders/${SHADER}"
        COMMENT "Compiling BrickOutline ${SHADER}"
    )
endforeach()

# LiveWallpaper Plugin (trimmed, looping video wallpaper via Media Foundation)
add_library(LiveWallpaper SHARED
    src/plugins/live_wallpaper/LiveWallpaperPlugin.cpp
)
target_link_libraries(LiveWallpaper PRIVATE d3d11 dxgi mfplat mfreadwrite mfuuid ole32)
target_compile_definitions(LiveWallpaper PRIVATE WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS NOMINMAX)
if(MSVC)
    target_compile_options(LiveWallpaper PRIVATE /W4 /permissive- /guard:cf /sdl /Zi)
    target_link_options(LiveWallpaper PRIVATE /GUARD:CF /DYNAMICBASE /NXCOMPAT /DEBUG /OPT:REF /OPT:ICF)
endif()
set_target_properties(LiveWallpaper PROPERTIES
    PREFIX ""
    PDB_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/pdb"
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)
foreach(SHADER LW_FullscreenVS.hlsl LW_VideoPS.hlsl)
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()
    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET LiveWallpaper POST_BUILD
        COMMAND fxc.exe /nologo /O3 /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:LiveWallpaper>/${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/live_wallpaper/Shaders/${SHADER}"
        COMMENT "Compiling LiveWallpaper ${SHADER}"
    )
endforeach()

# Model3D Plugin (interactive glTF model wallpaper)
add_library(Model3D SHARED
    src/plugins/model3d/Model3DPlugin.cpp
    src/plugins/model3d/GltfLoader.cpp
    src/plugins/model3d/ImageDecode.cpp
    src/plugins/model3d/SceneConfig.cpp
)
target_link_libraries(Model3D PRIVATE d3d11 dxgi windowscodecs ole32)
target_compile_definitions(Model3D PRIVATE WIN32_LEAN_AND_MEAN _CRT_SECURE_NO_WARNINGS)
if(MSVC)
    target_compile_options(Model3D PRIVATE /W4 /permissive- /guard:cf /sdl /Zi)
    target_link_options(Model3D PRIVATE /GUARD:CF /DYNAMICBASE /NXCOMPAT /DEBUG /OPT:REF /OPT:ICF)
endif()
set_target_properties(Model3D PROPERTIES
    PREFIX ""
    # Symbols stay out of plugins/ so the installer does not bundle them.
    PDB_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/pdb"
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_RELEASE "${CMAKE_BINARY_DIR}/Release/plugins"
    RUNTIME_OUTPUT_DIRECTORY_DEBUG "${CMAKE_BINARY_DIR}/Debug/plugins"
)

set(M3D_SHADERS
    M3D_ModelVS.hlsl
    M3D_ModelPS.hlsl
    M3D_FullscreenVS.hlsl
    M3D_BackgroundPS.hlsl
    M3D_CompositePS.hlsl
)

foreach(SHADER ${M3D_SHADERS})
    if (${SHADER} MATCHES ".*VS.*")
        set(PROFILE "vs_5_0")
    else()
        set(PROFILE "ps_5_0")
    endif()

    get_filename_component(SHADER_NAME ${SHADER} NAME_WE)
    add_custom_command(
        TARGET Model3D POST_BUILD
        COMMAND fxc.exe /nologo /O3 /T ${PROFILE} /E main /Fo "$<TARGET_FILE_DIR:Model3D>/${SHADER_NAME}.cso" "${CMAKE_CURRENT_SOURCE_DIR}/src/plugins/model3d/Shaders/${SHADER}"
        COMMENT "Compiling Model3D ${SHADER}"
    )
endforeach()
