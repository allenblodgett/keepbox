package com.allenjblodgett.keepbox.ui

import android.os.Build
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.dynamicDarkColorScheme
import androidx.compose.material3.dynamicLightColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext

/** Keepbox teal (the logo's gradient). */
val KeepboxTeal = Color(0xFF0D9488)
val KeepboxTealLight = Color(0xFF2DD4BF)

private val Light = lightColorScheme(primary = KeepboxTeal, secondary = Color(0xFF0F766E), tertiary = Color(0xFF14B8A6))
private val Dark = darkColorScheme(primary = KeepboxTealLight, secondary = Color(0xFF5EEAD4), tertiary = Color(0xFF2DD4BF))

/** Material You (the wallpaper's colours) where the phone has it; Keepbox teal otherwise. */
@Composable
fun KeepboxTheme(content: @Composable () -> Unit) {
    val dark = isSystemInDarkTheme()
    val context = LocalContext.current
    val scheme = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.S -> if (dark) dynamicDarkColorScheme(context) else dynamicLightColorScheme(context)
        dark -> Dark
        else -> Light
    }
    MaterialTheme(colorScheme = scheme, content = content)
}
