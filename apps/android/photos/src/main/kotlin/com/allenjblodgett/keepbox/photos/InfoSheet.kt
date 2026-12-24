package com.allenjblodgett.keepbox.photos

import android.content.Intent
import android.net.Uri
import android.text.format.Formatter
import android.widget.Toast
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Event
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Place
import androidx.compose.material.icons.filled.Star
import androidx.compose.material.icons.filled.StarBorder
import androidx.compose.material3.AssistChip
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import com.allenjblodgett.keepbox.core.Face
import com.allenjblodgett.keepbox.core.MediaAsset
import com.allenjblodgett.keepbox.core.MediaAssetDetail
import com.allenjblodgett.keepbox.core.Optional
import com.allenjblodgett.keepbox.core.faces
import com.allenjblodgett.keepbox.core.mediaAsset
import com.allenjblodgett.keepbox.core.setTags
import com.allenjblodgett.keepbox.core.updateAsset
import kotlinx.coroutines.launch
import java.util.Locale

/**
 * A photo's details (as on the iPhone's info panel): title, caption and rating
 * (editable where you may edit), when, where, the camera, tags, albums, people.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun InfoSheet(
    library: Library,
    start: MediaAsset,
    onDismiss: () -> Unit,
    onOpenAlbum: (MediaAssetDetail.AlbumRef) -> Unit,
    onOpenPerson: (id: java.util.UUID, name: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val client = library.client
    var asset by remember { mutableStateOf(start) }
    var detail by remember { mutableStateOf<MediaAssetDetail?>(null) }
    var faces by remember { mutableStateOf<List<Face>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(start.id) {
        runCatching { client.mediaAsset(start.id) }
            .onSuccess { (a, d) -> asset = a; detail = d; library.updated(a) }
            .onFailure { error = it.message }
        faces = runCatching { client.faces(start.id) }.getOrDefault(emptyList())
    }

    fun save(block: suspend () -> Unit) = scope.launch {
        runCatching { block() }.onFailure { Toast.makeText(context, it.message, Toast.LENGTH_LONG).show() }
    }

    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        val d = detail
        Column(Modifier.semantics { testTagsAsResourceId = true }.verticalScroll(rememberScrollState()).padding(bottom = 32.dp).testTag("info")) {
            if (d == null) {
                if (error != null) Text(error!!, Modifier.padding(24.dp)) else CircularProgressIndicator(Modifier.padding(24.dp))
                return@Column
            }
            val canEdit = d.canEdit

            // Title and caption: saved when you leave the field.
            Field("Title", asset.title.orEmpty(), canEdit, "infoTitle") { text ->
                val value = text.trim().ifEmpty { null }
                if (value != asset.title) save {
                    client.updateAsset(asset.id, title = Optional.Given(value))
                    asset = asset.copy(title = value)
                    library.updated(asset)
                }
            }
            Field("Caption", d.description.orEmpty(), canEdit, "infoCaption", singleLine = false) { text ->
                val value = text.trim().ifEmpty { null }
                if (value != d.description) save {
                    client.updateAsset(asset.id, description = Optional.Given(value))
                    detail = d.copy(description = value)
                }
            }
            Row(Modifier.padding(horizontal = 12.dp)) {
                (1..5).forEach { n ->
                    IconButton(onClick = {
                        val rating = if (asset.rating == n) 0 else n
                        save { client.updateAsset(asset.id, rating = rating); asset = asset.copy(rating = rating); library.updated(asset) }
                    }, enabled = canEdit, modifier = Modifier.testTag("star$n")) {
                        Icon(if (asset.rating >= n) Icons.Filled.Star else Icons.Filled.StarBorder, "$n stars",
                            tint = if (asset.rating >= n) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }

            ListItem(
                headlineContent = { Text(formatDate(asset)) },
                leadingContent = { Icon(Icons.Filled.Event, null) },
            )
            ListItem(
                headlineContent = { Text(asset.originalName ?: "Untitled") },
                supportingContent = {
                    Text(listOfNotNull(
                        if (asset.width != null && asset.height != null) "${asset.width} × ${asset.height}" else null,
                        asset.width?.let { w -> asset.height?.let { h -> "%.1f MP".format(Locale.getDefault(), w * h / 1_000_000.0) } },
                        d.sizeBytes?.let { Formatter.formatShortFileSize(context, it) },
                        asset.durationMs?.let { clock(it / 1000) },
                    ).joinToString(" · "))
                },
                leadingContent = { Icon(Icons.Filled.Image, null) },
            )
            d.camera?.takeIf { it.make != null || it.model != null }?.let { c ->
                ListItem(
                    headlineContent = { Text(listOfNotNull(c.make, c.model?.removePrefix(c.make.orEmpty())?.trim()).joinToString(" ")) },
                    supportingContent = {
                        Text(listOfNotNull(
                            c.lens,
                            c.focalLength?.let { "${if (it % 1.0 == 0.0) it.toInt() else it} mm" },
                            c.fNumber?.let { "ƒ/${if (it % 1.0 == 0.0) it.toInt() else it}" },
                            c.exposureTime?.let { "$it s" },
                            c.iso?.let { "ISO $it" },
                        ).joinToString(" · "))
                    },
                    leadingContent = { Icon(Icons.Filled.CameraAlt, null) },
                )
            }
            d.location?.let { l ->
                val label = listOfNotNull(l.city, l.country).joinToString(", ")
                if (label.isNotEmpty() || l.latitude != null) {
                    ListItem(
                        headlineContent = { Text(label.ifEmpty { "Location" }) },
                        supportingContent = { if (l.latitude != null && l.longitude != null) Text("%.5f, %.5f".format(Locale.US, l.latitude, l.longitude)) },
                        leadingContent = { Icon(Icons.Filled.Place, null) },
                        modifier = Modifier.then(
                            if (l.latitude != null && l.longitude != null) Modifier.clickable {
                                val geo = Uri.parse("geo:${l.latitude},${l.longitude}?q=${l.latitude},${l.longitude}")
                                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, geo)) }
                            } else Modifier,
                        ),
                    )
                }
            }

            if (faces.any { it.personName != null }) {
                Section("People")
                FlowRow(Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    // A name opens that person's photos.
                    faces.filter { it.personId != null && it.personName != null }.distinctBy { it.personId }.forEach { face ->
                        AssistChip(
                            onClick = { onOpenPerson(face.personId!!, face.personName!!) },
                            label = { Text(face.personName!!) },
                            modifier = Modifier.testTag("person-${face.personName}"),
                        )
                    }
                }
            }

            Section("Tags")
            Tags(d.tags.map { it.name }, canEdit) { names ->
                save {
                    val saved = client.setTags(asset.id, names)
                    detail = d.copy(tags = saved.map { MediaAssetDetail.Tag(java.util.UUID.randomUUID(), it) })
                }
            }

            if (d.albums.isNotEmpty()) {
                Section("Albums")
                FlowRow(Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    d.albums.forEach { album -> AssistChip(onClick = { onOpenAlbum(album) }, label = { Text(album.title) }) }
                }
            }
        }
    }
}


@Composable
private fun Section(title: String) {
    Text(title, style = MaterialTheme.typography.titleSmall, color = MaterialTheme.colorScheme.primary,
        modifier = Modifier.padding(start = 16.dp, top = 16.dp, bottom = 4.dp))
}

@Composable
private fun Field(label: String, initial: String, enabled: Boolean, tag: String, singleLine: Boolean = true, onCommit: (String) -> Unit) {
    var text by remember(initial) { mutableStateOf(initial) }
    var focused by remember { mutableStateOf(false) }
    if (!enabled && initial.isEmpty()) return
    OutlinedTextField(
        text, { text = it },
        label = { Text(label) },
        enabled = enabled,
        singleLine = singleLine,
        keyboardOptions = KeyboardOptions(imeAction = if (singleLine) ImeAction.Done else ImeAction.Default),
        keyboardActions = KeyboardActions(onDone = { onCommit(text) }),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).testTag(tag).onFocusChanged {
            if (focused && !it.isFocused) onCommit(text)
            focused = it.isFocused
        },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Tags(names: List<String>, canEdit: Boolean, onChange: (List<String>) -> Unit) {
    var adding by remember { mutableStateOf("") }
    FlowRow(Modifier.padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        names.forEach { name ->
            InputChip(
                selected = false, onClick = {}, label = { Text(name) },
                trailingIcon = if (canEdit) {
                    { Icon(Icons.Filled.Close, "Remove $name", Modifier.size(16.dp).clickable { onChange(names - name) }) }
                } else null,
            )
        }
        if (names.isEmpty() && !canEdit) Text("None", color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
    if (canEdit) {
        OutlinedTextField(
            adding, { adding = it },
            placeholder = { Text("Add a tag") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = {
                val new = adding.split(',').map { it.trim() }.filter { it.isNotEmpty() && it !in names }
                if (new.isNotEmpty()) onChange(names + new)
                adding = ""
            }),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).testTag("infoTag"),
        )
    }
}
