<?php
/**
 * Plugin Name: BDS Satellite UTM
 * Description: Ставит UTM-метки спутника на все ссылки на bigdataschool.ru и по желанию переводит старые страницы курсов спутника на курсы BDS.
 * Version: 1.0.0
 * Author: BigDataSchool
 *
 * Зачем (решение автора 2026-12-16): трафик со спутника на bigdataschool.ru должен быть виден в отчётах по
 * источнику. Конвейер метит только ссылки на курсы в своих статьях (src/lib/publish/courses.ts). Шапка,
 * подвал, старые посты и страницы курсов остаются без меток, а баннеры старых постов идут с
 * utm_source=bigdataschool и в отчётах выглядят внутренними переходами.
 *
 * Что делает:
 * 1. На каждой странице сайта у каждой ссылки на bigdataschool.ru ставит
 *    utm_source=<домен спутника>&utm_medium=satellite&utm_campaign=<slug страницы>.
 *    Ссылка, у которой utm_source уже равен домену спутника, не меняется. Чужие метки заменяются, прежняя
 *    кампания уходит в utm_content. Записи в базе плагин не трогает: метки ставятся при отдаче страницы.
 * 2. Если в wp-config.php задано define( 'BDS_SAT_COURSE_REDIRECT', true ), страница курса спутника из
 *    карты BDS_SAT_COURSE_MAP отдаёт 301 на курс BDS с метками (utm_campaign=course_redirect). Карта
 *    совпадает с `courses[].replaces` конфига сайта. Без константы редиректов нет.
 *
 * После выкладки сбросить страничный кэш (nginx, WP Rocket).
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

const BDS_SAT_UTM_TARGET = 'bigdataschool.ru';
const BDS_SAT_UTM_MEDIUM = 'satellite';

/** Старые пути курсов спутника → курс BDS. Ключ верхнего уровня — домен спутника. */
const BDS_SAT_COURSE_MAP = array(
	'spark-school.ru' => array(
		'/courses/apache-spark-core/'                                 => '/courses/apache-spark-core/',
		'/courses/apache-spark-sql/'                                  => '/courses/apache-spark-sql/',
		'/courses/apache-spark-data-analyz/'                          => '/courses/apache-spark-sql/',
		'/courses/apache-spark-structured-streaming/'                 => '/courses/apache-spark-sql/',
		'/courses/apache-spark-machine-learning/'                     => '/courses/apache-spark-sql/',
		'/courses/apache-spark-graphframe/'                           => '/courses/apache-spark-sql/',
		'/courses/graphframe-algorithms-business-applications/'       => '/courses/apache-spark-sql/',
	),
);

/** Домен спутника без www. */
function bds_sat_utm_site_host() {
	$host = (string) wp_parse_url( home_url(), PHP_URL_HOST );
	return strtolower( preg_replace( '/^www\./i', '', $host ) );
}

/** Адрес bigdataschool.ru с метками спутника. Не адрес BDS или уже помеченный спутником — как был. */
function bds_sat_utm_url( $url, $site_host, $campaign ) {
	$decoded = str_replace( array( '&amp;', '&#038;', '&#38;' ), '&', $url );
	$parts   = wp_parse_url( $decoded );
	if ( empty( $parts['host'] ) ) {
		return $url;
	}
	if ( strtolower( preg_replace( '/^www\./i', '', $parts['host'] ) ) !== BDS_SAT_UTM_TARGET ) {
		return $url;
	}
	$query = array();
	if ( ! empty( $parts['query'] ) ) {
		parse_str( $parts['query'], $query );
	}
	if ( isset( $query['utm_source'] ) && $query['utm_source'] === $site_host ) {
		return $url;
	}
	$old_campaign = isset( $query['utm_campaign'] ) ? (string) $query['utm_campaign'] : '';
	unset( $query['utm_source'], $query['utm_medium'], $query['utm_campaign'] );
	$query['utm_source']   = $site_host;
	$query['utm_medium']   = BDS_SAT_UTM_MEDIUM;
	$query['utm_campaign'] = $campaign;
	if ( '' !== $old_campaign && ! isset( $query['utm_content'] ) ) {
		$query['utm_content'] = $old_campaign;
	}
	$path = isset( $parts['path'] ) ? $parts['path'] : '/';
	$out  = 'https://' . BDS_SAT_UTM_TARGET . $path . '?' . http_build_query( $query, '', '&', PHP_QUERY_RFC3986 );
	if ( isset( $parts['fragment'] ) ) {
		$out .= '#' . $parts['fragment'];
	}
	return str_replace( '&', '&amp;', $out );
}

/** Метки на всех href страницы. Картинки, стили и скрипты (src, link rel) не затрагиваются: только <a>. */
function bds_sat_utm_html( $html, $site_host, $campaign ) {
	if ( false === stripos( $html, BDS_SAT_UTM_TARGET ) ) {
		return $html;
	}
	$out = preg_replace_callback(
		'~(<a\b[^>]*?\bhref=)(["\'])((?:https?:)?//(?:www\.)?bigdataschool\.ru(?:[/?#][^"\']*)?)\2~i',
		static function ( $m ) use ( $site_host, $campaign ) {
			$url = 0 === strpos( $m[3], '//' ) ? 'https:' . $m[3] : $m[3];
			return $m[1] . $m[2] . bds_sat_utm_url( $url, $site_host, $campaign ) . $m[2];
		},
		$html
	);
	return null === $out ? $html : $out;
}

/** Кампания — slug страницы: запись, страница, курс. У главной — home, у списков — archive. */
function bds_sat_utm_campaign() {
	if ( is_front_page() || is_home() ) {
		return 'home';
	}
	if ( is_singular() ) {
		$post = get_queried_object();
		if ( $post instanceof WP_Post && '' !== $post->post_name ) {
			return $post->post_name;
		}
	}
	return 'archive';
}

add_action(
	'template_redirect',
	static function () {
		if ( is_admin() || is_feed() || is_robots() || wp_doing_ajax() || ( defined( 'REST_REQUEST' ) && REST_REQUEST ) ) {
			return;
		}
		$site_host = bds_sat_utm_site_host();

		if ( defined( 'BDS_SAT_COURSE_REDIRECT' ) && BDS_SAT_COURSE_REDIRECT && isset( BDS_SAT_COURSE_MAP[ $site_host ] ) ) {
			$path = isset( $_SERVER['REQUEST_URI'] ) ? (string) wp_parse_url( wp_unslash( $_SERVER['REQUEST_URI'] ), PHP_URL_PATH ) : '';
			$path = rtrim( $path, '/' ) . '/';
			if ( isset( BDS_SAT_COURSE_MAP[ $site_host ][ $path ] ) ) {
				$target = 'https://' . BDS_SAT_UTM_TARGET . BDS_SAT_COURSE_MAP[ $site_host ][ $path ];
				$target = str_replace( '&amp;', '&', bds_sat_utm_url( $target, $site_host, 'course_redirect' ) );
				// wp_safe_redirect пускает только свой домен: адрес собран из константы, не из запроса.
				wp_redirect( $target, 301, 'BDS Satellite UTM' ); // phpcs:ignore WordPress.Security.SafeRedirect
				exit;
			}
		}

		$campaign = bds_sat_utm_campaign();
		ob_start(
			static function ( $html ) use ( $site_host, $campaign ) {
				return bds_sat_utm_html( $html, $site_host, $campaign );
			}
		);
	},
	0
);
