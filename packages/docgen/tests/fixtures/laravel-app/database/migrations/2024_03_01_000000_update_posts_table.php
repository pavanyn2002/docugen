<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::table('posts', function (Blueprint $table) {
            $table->text('body')->nullable();
            $table->dropColumn('legacy_code');
            $table->renameColumn('slug', 'permalink');
            $table->userstamps();
        });

        Schema::dropIfExists('drafts');
        Schema::rename('teams', 'groups');

        DB::statement('ALTER TABLE posts ADD COLUMN search tsvector');
    }

    public function down(): void
    {
        Schema::table('posts', function (Blueprint $table) {
            $table->string('legacy_code');
        });
    }
};
