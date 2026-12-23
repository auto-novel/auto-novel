create table if not exists banner
(
    id           bigint generated always as identity primary key,
    type         smallint    not null default 0,
    key          text        not null,
    link_url     text,
    focal_x      double precision not null default 0.5 check (focal_x between 0 and 1),
    focal_y      double precision not null default 0.5 check (focal_y between 0 and 1),
    sort_order   int         not null default 0,
    is_active    boolean     not null default true,
    created_at   timestamptz not null default current_timestamp,
    updated_at   timestamptz not null default current_timestamp
);

comment on table banner is 'Banner 图片';
comment on column banner.id is 'Banner ID';
comment on column banner.type is 'Banner 的位置: 0=首页';
comment on column banner.key is 'R2 对象 Key';
comment on column banner.link_url is '点击跳转地址，NULL=不跳转';
comment on column banner.focal_x is '原图焦点横坐标，0=左，1=右';
comment on column banner.focal_y is '原图焦点纵坐标，0=上，1=下';
comment on column banner.sort_order is '轮播顺序，数值越小越靠前，同值按 ID 升序排列';
comment on column banner.is_active is '是否参与轮换';
comment on column banner.created_at is '创建时间';
comment on column banner.updated_at is '最后修改时间，由应用层更新';

create table if not exists wenku_volume
(
    id               bigint generated always as identity primary key,
    novel_id         bigint,
    position         integer check (position >= 0),
    title            text        not null,
    language         text        not null,
    source_name      text        not null,
    source_path      text        not null unique,
    source_format    text        not null check (source_format in ('txt', 'epub')),
    source_hash      text        not null,
    source_size      bigint      not null check (source_size > 0),
    parser_version   int         not null,
    warnings         jsonb       not null default '[]',
    created_at       timestamptz not null default current_timestamp,
    updated_at       timestamptz not null default current_timestamp
);

comment on table wenku_volume is '文库卷原文件及最近一次成功解析的信息';

create table if not exists wenku_legacy_volume
(
    volume_id       bigint primary key references wenku_volume on delete cascade,
    legacy_novel_id text not null
);

comment on table wenku_legacy_volume is '文库小说迁移前，记录 MongoDB 小说 ID 和新卷的关联';
create index if not exists wenku_legacy_volume_novel on wenku_legacy_volume (legacy_novel_id);

create table if not exists wenku_chapter
(
    id           bigint generated always as identity primary key,
    volume_id    bigint      not null references wenku_volume on delete cascade,
    source_key   text        not null,
    position     int         not null check (position >= 0),
    title        text        not null,
    content      jsonb       not null,
    text_hash    text        not null,
    char_count   int         not null check (char_count >= 0),
    archived_at  timestamptz,
    created_at   timestamptz not null default current_timestamp,
    updated_at   timestamptz not null default current_timestamp,
    unique (volume_id, source_key)
);

comment on table wenku_chapter is '文库章节；归档后保留来源键与译文，供重新解析恢复';
create unique index if not exists wenku_chapter_position on wenku_chapter (volume_id, position) where archived_at is null;

create table if not exists wenku_chapter_translation
(
    chapter_id       bigint      not null references wenku_chapter on delete cascade,
    translator       text        not null,
    target_language  text        not null,
    title            text        not null,
    content          jsonb       not null,
    source_text_hash text        not null,
    glossary_hash    text        not null,
    created_at       timestamptz not null default current_timestamp,
    updated_at       timestamptz not null default current_timestamp,
    primary key (chapter_id, translator, target_language)
);

comment on table wenku_chapter_translation is '按章节、翻译器和目标语言区分的译文';
