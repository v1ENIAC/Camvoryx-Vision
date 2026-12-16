package net.camvoryx.vision;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;

public final class SharedFiles extends ContentProvider {
    @Override public boolean onCreate() { return true; }
    private File file(Uri uri) throws FileNotFoundException {
        if (uri.getPathSegments().size() != 1 || getContext() == null) throw new FileNotFoundException();
        String name = uri.getLastPathSegment();
        if (!"update.apk".equals(name) && !"Camvoryx-Vision.log.txt".equals(name)) throw new FileNotFoundException();
        return new File(getContext().getCacheDir(), name);
    }
    @Override public String getType(Uri uri) {
        return "update.apk".equals(uri.getLastPathSegment()) ? "application/vnd.android.package-archive" : "text/plain";
    }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(file(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }
    @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
        try {
            File file = file(uri);
            String[] columns = projection == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : projection;
            Object[] values = new Object[columns.length];
            for (int i = 0; i < columns.length; i++) {
                values[i] = switch (columns[i]) {
                    case OpenableColumns.DISPLAY_NAME -> file.getName();
                    case OpenableColumns.SIZE -> file.length();
                    default -> null;
                };
            }
            MatrixCursor cursor = new MatrixCursor(columns);
            cursor.addRow(values);
            return cursor;
        } catch (FileNotFoundException error) { return null; }
    }
    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String s, String[] a) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String s, String[] a) { throw new UnsupportedOperationException(); }
}
