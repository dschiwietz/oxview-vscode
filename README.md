# oxView for VS Code

View oxDNA / oxRNA simulation output in [oxView](https://github.com/sulcgroup/oxdna-viewer) from inside VS Code. You don't need to download the files first.

## Usage

In the Explorer, right-click and choose **Open in oxView**:

| Selection | What happens |
|---|---|
| a `.top` **and** a `.dat`/`.conf` (Ctrl/Cmd-click both) | Both are loaded |
| only a `.top` | Pick a configuration/trajectory from the same folder (`last_conf.dat` is suggested first) |
| only a `.dat`/`.conf` | The `.top` in the same folder is used (you choose if there are several) |
| a **folder** | Pick a topology and a configuration from that folder |
| `.oxview`, `.pdb`, `.cif`, `.xyz` | Loaded on its own |
| any extra files (`.par`, `.json` overlays, `*force*.txt`, `.cam`, …) | Passed along with the selection |

### Drag and drop

The Explorer has an **oxView** section (bottom of the sidebar). Drag files or folders from the Explorer onto it:
* With **no viewer open**, the drop opens a new one. A lone `.top` or `.dat` is completed with its partner, as with *Open in oxView*.
* With a viewer open, the dropped files are **added to the active viewer** unchanged, as if dropped onto oxView itself. Use this for a trajectory, `.json` overlay, `.par` file, or a second structure (`.top` + `.dat` together).

The section also lists the files loaded in the active viewer. Click one to open it.

(Dropping directly onto the oxView tab is not possible: VS Code switches off pointer events on webviews while a drag from the Explorer is in progress.)

The **⟳** button in the top-right of the oxView tab re-reads the files from disk. Use it while a simulation is still running.
You can also run **oxView: Open in oxView** from the Command Palette.

## Settings

* `oxview.url`: the oxView instance to embed (default `https://sulcgroup.github.io/oxdna-viewer/`). Point it at your own copy if you host one.
* `oxview.warnFileSizeMB`: ask before loading selections larger than this (default 500 MB). Large trajectories are sent in full to the oxView tab and held in memory.

## Notes

* The viewer runs on your **local** machine, which needs internet access to reach oxView. The server does not.
* Exporting from oxView (downloads) happens in the embedded browser, so saving may not work. Edit structures in the full oxView if you need to export them.

## Install

`code --install-extension oxview-vscode-0.3.1.vsix`, or *Extensions → … → Install from VSIX…*.
Install it **locally**. It then also works in every Remote-SSH window.

## Credits

[oxView](https://github.com/sulcgroup/oxdna-viewer) is developed by the Šulc group; this extension only embeds it. The icon is the oxView logo.

## License

MIT (this extension). oxView itself is licensed separately, see its repository.
